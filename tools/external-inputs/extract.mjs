#!/usr/bin/env node
// tools/external-inputs/extract.mjs DIR OUT [--lock FILE] [--tsv FILE] : takes the VST3 binaries out of the external plugin installers in DIR, and writes each one to OUT/<plugin>/.
// DIR's installers are first checked against the lock (as check.mjs does); nothing is taken out when a check fails. NSIS installers are read by 7-Zip (sevenzip.mjs) or nsis.mjs,
// Inno Setup installers by inno.mjs. No installer is run. --tsv FILE writes the list (plugin, path, bytes, sha256, imports; TAB separated).
// Each binary's PE imports must be the import column of its row in inputs/external-plugins.tsv (checkImports): a binary with no row, or with a row that differs, is refused
// before anything is written (fail closed). Prints one JSON line per binary. Exit: 0 when every plugin gives a binary, 1 otherwise (or when a check fails), 64 for a usage error.
// tools/external-inputs/extract.mjs --inno FILE OUT : takes the VST3 and VST2 binaries of one Inno Setup installer (a version that inno.mjs reads: 5.5.7 (u), 6.0.0 (u), 6.1.0,
// 6.4.0.1, 6.4.2, 6.4.2-xxhash or 6.7.0) out of FILE, and writes each one to OUT/<plugin>/. FILE is checked against ci/artifacts.lock; each binary is checked against the size and sha256 of
// its row in inputs/external-plugins.tsv before anything is written (fail closed). Exit: 0 when every row gives a binary, 1 when a check fails, 64 for a usage error.
// tools/external-inputs/extract.mjs --file FILE OUT [--tsv FILE] : inspection aid only (outputs MUST NOT be wired into lift/ without ci/artifacts.lock and
// inputs/external-plugins.tsv verification per L-009): takes all VST3 PE binaries out of one standalone installer FILE (Inno Setup, NSIS or 7-Zip archive)
// without requiring ci/artifacts.lock or inputs/external-plugins.tsv, writing each one to OUT/<plugin>/<base> and printing one JSON line per binary. Exit: 0 when at
// least one binary is extracted, 1 otherwise, 64 for a usage error.
// tools/external-inputs/extract.mjs --extra GROUP OUT : takes the VST3 modules out of the additional installers of GROUP (ci/external-extra.tsv, read from
// lift/out-app/external-extra/GROUP/), and writes each one to OUT/<plugin>/. The rows are the VST3 rows (format VST3, VST3(...)) of inputs/external-plugins.tsv for each
// installer, plus VST2 and shared cores for the block-compressed NSIS variant. An Inno Setup loader (isInnoSetupFile) is read as Inno Setup (inno.mjs: Valhalla Room 5.5.7, Valhalla Freq Echo/Space Modulator/Supermassive 6.0.0, SublabXL 6.1.0, MAIM 6.4.0.1; a version it does not read is
// refused, not read by 7-Zip), and its rows name its files by innoName ({code:GetDir|VST3x64}\X.vst3 is code$GetDir$VST3x64/X.vst3). A `.zip` wrapping a single `.exe`
// installer (with zero direct row matches and zero nested `.zip` archives) is unwrapped up to depth 1 (fail closed on multi-`.exe`, non-installer, or nested zip-in-zip).
// Any other (direct zip, NSIS, and InstallAware: Massive XL 2.0.1, whose archive inside has the item data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3) is read by its 7-Zip items. A row names an item when
// the two paths agree segment by segment from their ends, and differ by at most one leading segment (the archive's root folder may be left out on either side:
// Sylenth1's item has "Sylenth1 v3.075/", Fresh Air's row has "Fresh Air.Win/"). Each <...> in a row is the text of one segment (a vendor folder). Exactly one item
// must match a row (fail closed). Each installer is checked against ci/artifacts.lock first, and nothing is written unless every row matches. Exit: 0 when every
// row gives a binary, 1 when a check fails, 64 for a usage error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDir, externalEntries, LIST_FILE, lockEntry, safeKey, safeName, safePathArg } from './check.mjs';
import { innoFiles, isInnoSetupFile } from './inno.mjs';
import { nsisBlockFiles } from './nsis.mjs';
import { isPe, peImports } from './pe.mjs';
import { sevenZipList, sevenZipRead } from './sevenzip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VST3 = /\.vst3$/i;
const EXE = /\.exe$/i;
const ZIP_EXT = /\.zip$/i;
const PLUGIN_TSV = path.join(ROOT, 'inputs/external-plugins.tsv');
const EXTRA_TSV = path.join(ROOT, 'ci/external-extra.tsv');
const EXTRA_DIR = path.join(ROOT, 'lift/out-app/external-extra');
const RESTORED_INPUTS = [path.join(ROOT, 'lift/out-app/external'), EXTRA_DIR];
const PLUGIN_TSV_COLUMNS = 10;
const INNO_FORMATS = ['VST3', 'VST2'];
const VST3_FORMAT = /^VST3(\(|$)/;
const NSIS_FORMAT = /^(?:VST[23]|共有コア)(\(|（|$)/;

/** the plugin name of a lock description: "Serum 2 2.1.5 (VST3)" -> "Serum 2" */
export function pluginName(used) {
  return used.replace(/ \(VST3\)$/, '').replace(/ \d[\d.]*$/, '');
}

/** extracts the single `.exe` entry of a zip archive into a temp dir (cleaned up on return/throw) for depth-1 inspection */
function withExtractedZipExe(zipFile, exeEntry, fn) {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-zip-'));
  try {
    const innerFile = path.join(tmpDir, 'installer.exe');
    fs.writeFileSync(innerFile, sevenZipRead(zipFile, exeEntry));
    return fn(innerFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** validates that a zip archive wraps exactly one `.exe` installer with zero nested `.zip` archives (fail closed) */
function singleZipExeEntry(list) {
  const zips = list.files.filter((p) => ZIP_EXT.test(p));
  if (zips.length > 0) throw new Error(`zip 内にネストした zip が ${zips.length} 件ある（最大深度 1 のため拒否）`);
  const exes = list.files.filter((p) => EXE.test(p));
  if (exes.length !== 1) throw new Error(`zip 内の .exe インストーラが ${exes.length} 件ある（単一 .exe でなければ拒否）`);
  return exes[0];
}

/** whether `file` begins with a ZIP signature (PK\x03\x04 or PK\x05\x06) so stored/uncompressed inner loaders are never misprobed directly */
function isZipHeader(file) {
  const head = Buffer.alloc(4);
  const fd = fs.openSync(file, 'r');
  try {
    const n = fs.readSync(fd, head, 0, 4, 0);
    return n === 4 && head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));
  } finally {
    fs.closeSync(fd);
  }
}

/** the VST3 binaries of one installer: [{ path, data }], with the path under the VST3 folder (the install prefix left out). Unwraps a single `.exe` in a `.zip` up to depth 1. */
export function binariesOf(file, depth = 0) {
  if (!isZipHeader(file)) {
    if (isInnoSetupFile(file)) {
      return innoFiles(fs.readFileSync(file), (dest) => VST3.test(dest))
        .filter((f) => isPe(f.data))
        .map((f) => ({ path: f.dest.replace(/^\{[^}]*\}[\\/]/, '').replace(/\\/g, '/'), data: f.data }));
    }
    const nsis = nsisBlockFiles(file);
    if (nsis !== null) return nsis.filter((f) => VST3.test(f.path));
  }
  const list = sevenZipList(file);
  if (list.zip && depth >= 1) throw new Error('zip 内のネストした zip は最大深度 1 を超えるため拒否');
  const direct = list.paths.filter((p) => VST3.test(p)).flatMap((p) => {
    const data = sevenZipRead(file, p);
    if (!isPe(data)) return [];
    const i = p.toLowerCase().indexOf('/vst3/');
    if (list.nsis) return i >= 0 ? [{ path: p.slice(i + '/vst3/'.length), data }] : [];
    return [{ path: i >= 0 ? p.slice(i + '/vst3/'.length) : p, data }];
  });
  if (direct.length > 0 || !list.zip) return direct;
  const exeEntry = singleZipExeEntry(list);
  const inner = withExtractedZipExe(file, exeEntry, (innerFile) => binariesOf(innerFile, depth + 1));
  if (inner.length === 0) throw new Error(`zip 内の ${exeEntry} から VST3 バイナリが見つからない（対応インストーラではない）`);
  return inner;
}

/**
 * the columns of each row of inputs/external-plugins.tsv (after its header, checked to be the 10 columns ending in sha256). Each row must have 10 columns, a
 * whole byte count, a 64-digit sha256 and a safe path (no absolute path, no ".." segment), so that a malformed row is refused whichever installer it names.
 */
function pluginLines(tsvText) {
  const [head, ...lines] = tsvText.split(/\r\n|\r|\n/).filter((ln) => ln !== '');
  const cols = (head ?? '').split('\t');
  if (cols.length !== PLUGIN_TSV_COLUMNS || cols[PLUGIN_TSV_COLUMNS - 1] !== 'sha256') throw new Error('inputs/external-plugins.tsv の見出しが sha256 で終わる 10 列ではない');
  return lines.map((ln) => {
    const c = ln.split('\t');
    if (c.length !== PLUGIN_TSV_COLUMNS || !/^\d+$/.test(c[4]) || !/^[0-9a-f]{64}$/.test(c[9])) {
      throw new Error('inputs/external-plugins.tsv の行が 10 列・整数の大きさ・64 桁の sha256 ではない');
    }
    safeKey(c[3]);
    return c;
  });
}

const toRow = (c) => ({
  plugin: c[0], path: c[3], base: safeName(path.posix.basename(c[3])), bytes: Number(c[4]), sha256: c[9], imports: c[6],
});

/** the rows of inputs/external-plugins.tsv for the installer `name` whose format passes `kind`: the path column is the PE's path */
function rowsOf(tsvText, name, kind) {
  return pluginLines(tsvText).filter((c) => c[1] === name && kind(c[2])).map(toRow);
}

/** the VST3 row of inputs/external-plugins.tsv for the plugin `plugin` whose PE is at `binaryPath` (matched as rowIndex matches items): throws unless exactly one row names it */
function vst3RowOf(tsvText, plugin, binaryPath) {
  const hits = pluginLines(tsvText).filter((c) => c[0] === plugin && VST3_FORMAT.test(c[2]) && namesItem(c[3], binaryPath));
  if (hits.length !== 1) throw new Error(`${plugin}: ${binaryPath} に当たる inputs/external-plugins.tsv の VST3 行が ${hits.length} 件ある（1 件でなければ拒否）`);
  return toRow(hits[0]);
}

/**
 * the PE `data` must import the DLLs of the row's import column (";"-separated). Both are compared as the set of their lower-case names: Windows resolves DLL names
 * without regard to case, and one DLL can have two import entries (Sylenth1's VST3 names KERNEL32.dll twice), so the row lists each DLL once. Throws when the sets differ,
 * when the row has no import column, or when `data` is not a PE image, so that nothing is taken out.
 */
export function checkImports(r, data) {
  if (typeof r.imports !== 'string') throw new Error(`${r.plugin}: ${r.path} に import 列が無い（inputs/external-plugins.tsv）`);
  if (!isPe(data)) throw new Error(`${r.plugin}: ${r.path} は PE ではない`);
  const want = [...new Set((r.imports === '' ? [] : r.imports.split(';')).map((n) => n.toLowerCase()))].sort();
  const got = [...new Set(peImports(data))].sort();
  if (JSON.stringify(want) !== JSON.stringify(got)) {
    throw new Error(`${r.plugin}: ${r.path} の import が inputs/external-plugins.tsv と違う（取り出した ${got.join(';')} / 表 ${want.join(';')}）`);
  }
}

/** the VST3 and VST2 rows of inputs/external-plugins.tsv for the installer `name` (an Inno Setup installer has both) */
export function inventoryRows(tsvText, name) {
  return rowsOf(tsvText, name, (format) => INNO_FORMATS.includes(format));
}

/** the VST3 rows of inputs/external-plugins.tsv for the installer `name` whatever their note: VST3, VST3(VST2 と同じ PE), VST3(ローダー) */
export function vst3Rows(tsvText, name) {
  return rowsOf(tsvText, name, (format) => VST3_FORMAT.test(format));
}

/** the installers of `group` in ci/external-extra.tsv: [{ group, slug, key, name }] (preserves full R2 key for nested paths; each row has 5 columns) */
export function extraInstallers(tsvText, group) {
  safeName(group);
  return tsvText.split(/\r\n|\r|\n/).filter((ln) => ln !== '' && !ln.startsWith('#')).map((ln) => {
    const c = ln.split('\t');
    if (c.length !== 5) throw new Error('ci/external-extra.tsv の行が 5 列ではない');
    return c;
  }).filter((c) => c[1] === group).map((c) => ({
    group: c[1], slug: c[0], key: safeKey(c[2]), name: safeName(path.posix.basename(c[2])),
  }));
}

/** resolves the unique ci/artifacts.lock key whose basename is `name` (handles nested keys such as installers/Softube/...; fails closed if missing or ambiguous) */
export function lockKeyForName(lockText, name) {
  safeName(name);
  const hits = lockText.split(/\r\n|\r|\n/)
    .filter((ln) => ln !== '' && !ln.startsWith('#'))
    .map((ln) => ln.split('\t')[0])
    .filter((key) => key && path.posix.basename(key) === name);
  if (hits.length !== 1) throw new Error(`ci/artifacts.lock で ${name} に一致する key が ${hits.length} 件ある（1 件でなければ拒否）`);
  return hits[0];
}

/** a destination of an Inno Setup installer, named as inputs/external-plugins.tsv names the PE's path: {code:GetDir|VST3x64}\X.vst3 is code$GetDir$VST3x64/X.vst3 */
export function innoName(dest) {
  return dest.replace(/\\/g, '/').replace(/\{([^}]*)\}/g, (_, c) => c.replace(/^code:/, 'code$').replace(/\|/g, '$'));
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** one segment of a row's path as a pattern: each <...> is the text of one segment (a vendor folder such as "<提供元>"), the rest of the segment is literal */
function segmentPattern(seg) {
  return new RegExp(`^${seg.split(/<[^>]*>/).map(escapeRegExp).join('[^/]+')}$`);
}

/**
 * whether the row's path `row` names the item's path `item` (both "/"-separated): the two agree segment by segment from their ends, and differ by at most one leading
 * segment (the archive's root folder: Sylenth1's item has "Sylenth1 v3.075/", Fresh Air's row has "Fresh Air.Win/"). The size and sha256 of the row then check the
 * match, so a wrong item is refused, not taken.
 */
export function namesItem(row, item) {
  const r = row.split('/');
  const t = item.split('/');
  if (Math.abs(r.length - t.length) > 1) return false;
  const n = Math.min(r.length, t.length);
  return r.slice(r.length - n).every((seg, i) => segmentPattern(seg).test(t[t.length - n + i]));
}

/** the index of the one item of `names` (item paths) that the row names: throws unless exactly one item matches, so that nothing is taken out */
function rowIndex(r, names, exactDepth = false) {
  const hits = names.flatMap((name, i) => ((!exactDepth || r.path.split('/').length === name.split('/').length) && namesItem(r.path, name) ? [i] : []));
  if (hits.length !== 1) throw new Error(`${r.plugin}: ${r.path} に当たる項目が ${hits.length} 件ある（1 件でなければ取り出さない）`);
  return hits[0];
}

/** the binary of the row `r` from the item `item`, throws when its size or sha256 is not the row's */
function checkedBinary(r, item, data) {
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  if (data.length !== r.bytes || sha256 !== r.sha256) throw new Error(`${r.plugin}: ${r.path} の大きさか sha256 が inputs/external-plugins.tsv と違う`);
  checkImports(r, data);
  return { plugin: r.plugin, base: safeName(path.posix.basename(item)), data, sha256 };
}

/**
 * the binaries of the rows, each read by `read(item)` from the items `paths` of an installer (7-Zip's item paths): throws when a row names no item or more than
 * one, or when its size or sha256 is not the row's, so that nothing is taken out
 */
export function matchPathRows(rows, paths, read) {
  return rows.map((r) => {
    const item = paths[rowIndex(r, paths)];
    return checkedBinary(r, item, read(item));
  });
}

/**
 * the binary of each row, from `files` ([{ dest, data }] as innoFiles gives them): throws when a row names no file or more than one, or when its size or sha256
 * is not the row's, so that nothing is taken out
 */
export function matchRows(rows, files) {
  const names = files.map((f) => innoName(f.dest));
  return rows.map((r) => {
    const i = rowIndex(r, names);
    return checkedBinary(r, names[i], files[i].data);
  });
}

/** the binaries of the rows, read from the Inno Setup installer `buf` (only the files of the rows are decoded) */
export function innoPlugins(buf, rows) {
  return matchRows(rows, innoFiles(buf, (dest) => rows.some((r) => namesItem(r.path, innoName(dest)))));
}

/**
 * why the staging folder `out` must not be emptied and created again, or null when it may be. Refused: the file system root, the repository or a folder that
 * contains it; a folder inside the repository other than `.tmp-*` at its top or one below lift/out-app/; and a folder that contains or lies in an input or in a
 * restored folder (RESTORED_INPUTS), so that no tracked source and no restored installer is ever removed.
 */
export function stageRefusal(out, inputs) {
  const target = path.resolve(out);
  const within = (p, base) => p === base || p.startsWith(base + path.sep);
  if (target === path.parse(target).root || within(ROOT, target)) return 'ファイル・システムの根か、リポジトリを含むフォルダ';
  if (within(target, ROOT)) {
    const [top, sub, ...rest] = path.relative(ROOT, target).split(path.sep);
    if (!(top.startsWith('.tmp-') || (top === 'lift' && sub === 'out-app' && rest.length > 0))) {
      return 'リポジトリの中の、.tmp-* でも lift/out-app/ の下でもないフォルダ';
    }
  }
  const overlaps = [...inputs, ...RESTORED_INPUTS].some((p) => within(path.resolve(p), target) || within(target, path.resolve(p)));
  return overlaps ? '入力か復元したフォルダと重なるフォルダ' : null;
}

/** the folder of a plugin under the staging folder: its name in lower case, its other characters as "-" */
const pluginDir = (plugin) => plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/**
 * opens the staging folder `out` for one run: checked by stageRefusal, then created. Returns the set of the plugin folders this run has renewed. The pipeline
 * (ss-build's extract stage) writes the external and the additional groups' modules into one folder, one run each, so a run renews only the plugin folders it writes.
 */
function openStage(out, inputs) {
  const refusal = stageRefusal(out, inputs);
  if (refusal) throw new Error(`取り出し先 ${out} は ${refusal} なので、作り直さない`);
  fs.mkdirSync(path.resolve(out), { recursive: true });
  return new Set();
}

/** empties and creates the folder of `plugin` under `out` before this run's first file of it, so nothing of an earlier run in that folder stays */
function renewPluginDir(out, plugin, renewed) {
  const dir = path.join(path.resolve(out), pluginDir(plugin));
  if (renewed.has(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  renewed.add(dir);
}

/** each binary written to out/<plugin>/<base> (the plugin's folder renewed by this run first), and its line printed */
function writeBinaries(binaries, out, inputs) {
  const renewed = openStage(out, inputs);
  for (const b of binaries) {
    renewPluginDir(out, b.plugin, renewed);
    const dest = path.join(out, pluginDir(b.plugin), b.base);
    fs.writeFileSync(dest, b.data);
    process.stdout.write(`${JSON.stringify({ plugin: b.plugin, path: b.base, bytes: b.data.length, sha256: b.sha256 })}\n`);
  }
}

/** the VST3 and VST2 binaries of one Inno Setup installer (a version that inno.mjs reads), written to out/<plugin>/ only when each matches its row of the inventory */
export function extractInno(file, out, { lockPath = path.join(ROOT, 'ci/artifacts.lock'), pluginTsvPath = PLUGIN_TSV } = {}) {
  const name = path.basename(file);
  const lock = fs.readFileSync(lockPath, 'utf8');
  const checked = checkDir([lockEntry(lock, lockKeyForName(lock, name))], path.dirname(file));
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const rows = inventoryRows(fs.readFileSync(pluginTsvPath, 'utf8'), name);
  if (rows.length === 0) throw new Error(`${name} は inputs/external-plugins.tsv に無い`);
  writeBinaries(innoPlugins(fs.readFileSync(file), rows), out, [file]);
  return 0;
}

/**
 * the checked binaries of one installer. Inno and block NSIS are parsed directly;
 * zip archives wrapping a single `.exe` installer are unwrapped up to depth 1 (fail closed);
 * other installers are read by their 7-Zip items.
 */
export function installerBinaries(file, rows, blockRows = () => rows, depth = 0) {
  if (!isZipHeader(file)) {
    if (isInnoSetupFile(file)) return rows.length ? innoPlugins(fs.readFileSync(file), rows) : [];
    const nsis = nsisBlockFiles(file);
    if (nsis !== null) return nsisPlugins(nsis, blockRows());
  }
  if (!rows.length) return [];
  const list = sevenZipList(file);
  if (list.zip && depth >= 1) throw new Error('zip 内のネストした zip は最大深度 1 を超えるため拒否');
  if (list.zip && !rows.some((r) => list.paths.some((p) => namesItem(r.path, p)))) {
    const exeEntry = singleZipExeEntry(list);
    return withExtractedZipExe(file, exeEntry, (innerFile) => installerBinaries(innerFile, rows, blockRows, depth + 1));
  }
  return matchPathRows(rows, list.paths, (item) => sevenZipRead(file, item));
}

function nsisPlugins(files, rows) {
  const paths = files.map((f) => f.path);
  return rows.map((row) => {
    const f = files[rowIndex(row, paths, true)];
    return checkedBinary(row, f.path, f.data);
  });
}

/**
 * the VST3 modules (also VST2 and shared cores for block NSIS) of the additional installers of `group`, written to out/<plugin>/ only when every row matches: each installer is
 * checked against ci/artifacts.lock first, then each row is matched and checked against its size and sha256 (nothing is written before all pass).
 * A group none of whose installers has a VST3 or block NSIS (VST2, shared core) row in inputs/external-plugins.tsv is not inventoried yet: it takes nothing out and answers 0 (Issue #2240).
 */
export function extractExtra(group, out, {
  extraTsvPath = EXTRA_TSV,
  extraDir = EXTRA_DIR,
  lockPath = path.join(ROOT, 'ci/artifacts.lock'),
  pluginTsvPath = PLUGIN_TSV,
} = {}) {
  const installers = extraInstallers(fs.readFileSync(extraTsvPath, 'utf8'), group);
  if (installers.length === 0) throw new Error(`${group} は ci/external-extra.tsv に無い`);
  const dir = path.join(extraDir, group);
  const lock = fs.readFileSync(lockPath, 'utf8');
  const checked = checkDir(installers.map(({ key }) => lockEntry(lock, key)), dir);
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const tsv = fs.readFileSync(pluginTsvPath, 'utf8');
  const hasRows = (name) => vst3Rows(tsv, name).length > 0 || rowsOf(tsv, name, (format) => NSIS_FORMAT.test(format)).length > 0;
  if (installers.every(({ name }) => !hasRows(name))) {
    process.stderr.write(`${group}: inputs/external-plugins.tsv に VST3 の行が無いので、取り出すモジュールは無い\n`);
    return 0;
  }
  const binaries = installers.flatMap(({ name }) => installerBinaries(path.join(dir, name), vst3Rows(tsv, name),
    () => rowsOf(tsv, name, (format) => NSIS_FORMAT.test(format))));
  if (binaries.length === 0) throw new Error(`${group} の installer に抽出対象の行が無い`);
  writeBinaries(binaries, out, [dir]);
  return 0;
}

/**
 * the VST3 binaries of the installers that `lockPath` and `listPath` name, read from `dir`, written to out/<plugin>/ only when every check passes: each installer is checked
 * against the lock first (as check.mjs does), then the PE imports of each binary are checked against the import column of its VST3 row in inputs/external-plugins.tsv
 * (checkImports), before anything is written. A binary with no such row, or with a row that differs, is refused and nothing is written.
 */
export function extractDir(dir, out, {
  lockPath = path.join(ROOT, 'ci/artifacts.lock'),
  listPath = LIST_FILE,
  pluginTsvPath = PLUGIN_TSV,
  tsv = null,
} = {}) {
  const entries = externalEntries(fs.readFileSync(lockPath, 'utf8'), fs.readFileSync(listPath, 'utf8'));
  const checked = checkDir(entries, dir);
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const pluginText = fs.readFileSync(pluginTsvPath, 'utf8');
  const found = entries.flatMap((e) => binariesOf(path.join(dir, e.name)).map((b) => ({ plugin: pluginName(e.used), b })));
  for (const { plugin, b } of found) checkImports(vst3RowOf(pluginText, plugin, b.path), b.data);
  const renewed = openStage(out, [dir]);
  const rows = [];
  const plugins = new Set();
  for (const { plugin, b } of found) {
    emitBinary(plugin, b, out, rows, renewed);
    plugins.add(plugin);
  }
  if (tsv) writeTsv(tsv, rows);
  return entries.every((e) => plugins.has(pluginName(e.used))) ? 0 : 1;
}

/** writes each extracted binary to out/<plugin>/<base> (the plugin's folder renewed by this run first), prints its JSON line, and appends its TSV row */
function emitBinary(plugin, b, out, rows, renewed) {
  renewPluginDir(out, plugin, renewed);
  const target = path.join(out, pluginDir(plugin), safeName(path.posix.basename(b.path)));
  fs.writeFileSync(target, b.data);
  const row = {
    plugin, path: b.path, bytes: b.data.length,
    sha256: crypto.createHash('sha256').update(b.data).digest('hex'),
    imports: peImports(b.data).join(';'),
  };
  rows.push(row);
  process.stdout.write(`${JSON.stringify({ plugin, path: row.path, bytes: row.bytes, sha256: row.sha256 })}\n`);
}

function writeTsv(tsv, rows) {
  const lines = ['plugin\tpath\tbytes\tsha256\timports', ...rows.map((r) => [r.plugin, r.path, r.bytes, r.sha256, r.imports].join('\t'))];
  fs.mkdirSync(path.dirname(tsv), { recursive: true });
  fs.writeFileSync(tsv, `${lines.join('\n')}\n`);
}

/** takes all VST3 PE binaries out of one standalone installer FILE without lock/TSV checks */
function extractFile(file, out, tsv) {
  const bins = binariesOf(file);
  if (bins.length === 0) throw new Error(`${file} から VST3 バイナリが見つからない`);
  const renewed = openStage(out, [file]);
  const rows = [];
  for (const b of bins) {
    const base = path.posix.basename(b.path);
    const plugin = base.slice(0, base.length - path.posix.extname(base).length);
    emitBinary(plugin, b, out, rows, renewed);
  }
  if (tsv) writeTsv(tsv, rows);
  return 0;
}

/** whether every CLI value passes its check; a refused value is named on stderr, and the caller exits 64 before anything is read or written */
function argsSafe(check) {
  try {
    check();
    return true;
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return false;
  }
}

function main(argv) {
  const args = [...argv];
  if (args[0] === '--file') {
    args.shift();
    let tsv = null;
    const at = args.indexOf('--tsv');
    if (at >= 0) {
      tsv = args[at + 1];
      if (!tsv) {
        process.stderr.write('usage: tools/external-inputs/extract.mjs --file FILE OUT [--tsv FILE]\n');
        return 64;
      }
      args.splice(at, 2);
    }
    if (args.length !== 2) {
      process.stderr.write('usage: tools/external-inputs/extract.mjs --file FILE OUT [--tsv FILE]\n');
      return 64;
    }
    if (!argsSafe(() => {
      safePathArg(args[0]);
      safePathArg(args[1]);
      if (tsv) safePathArg(tsv);
    })) return 64;
    try {
      return extractFile(args[0], args[1], tsv);
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
  }
  if (args[0] === '--extra') {
    if (args.length !== 3) {
      process.stderr.write('usage: tools/external-inputs/extract.mjs --extra GROUP OUT\n');
      return 64;
    }
    if (!argsSafe(() => {
      safeName(args[1]);
      safePathArg(args[2]);
    })) return 64;
    try {
      return extractExtra(args[1], args[2]);
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
  }
  if (args[0] === '--inno') {
    if (args.length !== 3) {
      process.stderr.write('usage: tools/external-inputs/extract.mjs --inno FILE OUT\n');
      return 64;
    }
    if (!argsSafe(() => {
      safePathArg(args[1]);
      safePathArg(args[2]);
    })) return 64;
    try {
      return extractInno(args[1], args[2]);
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
  }
  let lock = path.join(ROOT, 'ci/artifacts.lock');
  let tsv = null;
  for (const [flag, set] of [['--lock', (v) => (lock = v)], ['--tsv', (v) => (tsv = v)]]) {
    const at = args.indexOf(flag);
    if (at >= 0) {
      set(args[at + 1]);
      args.splice(at, 2);
    }
  }
  const [dir, out] = args;
  if (!dir || !out || args.length !== 2 || lock === undefined || tsv === undefined) {
    process.stderr.write('usage: tools/external-inputs/extract.mjs DIR OUT [--lock FILE] [--tsv FILE]\n');
    return 64;
  }
  if (!argsSafe(() => {
    safePathArg(dir);
    safePathArg(out);
    safePathArg(lock);
    if (tsv) safePathArg(tsv);
  })) return 64;
  try {
    return extractDir(dir, out, { lockPath: lock, tsv });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
