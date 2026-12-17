#!/usr/bin/env node
// tools/external-inputs/extract.mjs DIR OUT [--lock FILE] [--tsv FILE] : takes the VST3 binaries out of the external plugin installers in DIR, and writes each one to OUT/<plugin>/.
// DIR's installers are first checked against the lock (as check.mjs does); nothing is taken out when a check fails. NSIS installers are read by 7-Zip (sevenzip.mjs) or nsis.mjs,
// Inno Setup installers by inno.mjs. No installer is run. --tsv FILE writes the list (plugin, path, bytes, sha256, imports; TAB separated).
// Prints one JSON line per binary. Exit: 0 when every plugin gives a binary, 1 otherwise (or when a check fails), 64 for a usage error.
// tools/external-inputs/extract.mjs --inno FILE OUT : takes the VST3 and VST2 binaries of one Inno Setup installer (a version that inno.mjs reads: 5.5.7 (u), 6.0.0 (u), 6.1.0,
// 6.4.0.1, 6.4.2, 6.4.2-xxhash or 6.7.0) out of FILE, and writes each one to OUT/<plugin>/. FILE is checked against ci/artifacts.lock; each binary is checked against the size and sha256 of
// its row in inputs/external-plugins.tsv before anything is written (fail closed). Exit: 0 when every row gives a binary, 1 when a check fails, 64 for a usage error.
// tools/external-inputs/extract.mjs --file FILE OUT [--tsv FILE] : inspection aid only (outputs MUST NOT be wired into lift/ without ci/artifacts.lock and
// inputs/external-plugins.tsv verification per L-009): takes all VST3 PE binaries out of one standalone installer FILE (Inno Setup, NSIS or 7-Zip archive)
// without requiring ci/artifacts.lock or inputs/external-plugins.tsv, writing each one to OUT/<plugin>/<base> and printing one JSON line per binary. Exit: 0 when at
// least one binary is extracted, 1 otherwise, 64 for a usage error.
// tools/external-inputs/extract.mjs --extra GROUP OUT : takes the VST3, VST2 and shared core modules out of the additional installers of GROUP (ci/external-extra.tsv, read from
// lift/out-app/external-extra/GROUP/), and writes each one to OUT/<plugin>/. The rows are those of extractRows (formats VST3, VST3(...), VST2, 共有コア(...) and 共有コア DLL; AAX is
// not taken) of inputs/external-plugins.tsv for each installer. An installer with no row fails the group, and nothing is written. The non-PE files
// below a VST3 bundle of a row (Contents/Resources, presets, skins) are written to OUT/<plugin>/resources/<bundle>/ with their folders kept (bundleResources). An Inno Setup loader
// (isInnoSetupFile) is read as Inno Setup (inno.mjs: Valhalla Room 5.5.7, Valhalla Freq Echo/Space Modulator/Supermassive 6.0.0, SublabXL 6.1.0, MAIM 6.4.0.1; a version it does not read is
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
import { checkDir, externalEntries, LIST_FILE, lockEntry } from './check.mjs';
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
const PLUGIN_TSV_COLUMNS = 10;
const INNO_FORMATS = ['VST3', 'VST2'];
const VST3_FORMAT = /^VST3(\(|$)/;
/** the formats that extraction takes (Issue #1936): VST3, VST2 and the shared cores (共有コア(...) and 共有コア DLL); AAX is not taken */
const EXTRACT_FORMAT = /^(?:VST[23]|共有コア)(?:[(（ ]|$)/;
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

/** the columns of each row of inputs/external-plugins.tsv (after its header, checked to be the 10 columns ending in sha256) */
function pluginLines(tsvText) {
  const [head, ...lines] = tsvText.split(/\r\n|\r|\n/).filter((ln) => ln !== '');
  const cols = (head ?? '').split('\t');
  if (cols.length !== PLUGIN_TSV_COLUMNS || cols[PLUGIN_TSV_COLUMNS - 1] !== 'sha256') throw new Error('inputs/external-plugins.tsv の見出しが sha256 で終わる 10 列ではない');
  return lines.map((ln) => ln.split('\t'));
}

/** the rows of inputs/external-plugins.tsv for the installer `name` whose format passes `kind`: the path column is the PE's path */
function rowsOf(tsvText, name, kind) {
  return pluginLines(tsvText).filter((c) => c[1] === name && kind(c[2])).map((c) => ({
    plugin: c[0], path: c[3], base: path.posix.basename(c[3]), bytes: Number(c[4]), sha256: c[9],
  }));
}

/** the VST3 and VST2 rows of inputs/external-plugins.tsv for the installer `name` (an Inno Setup installer has both) */
export function inventoryRows(tsvText, name) {
  return rowsOf(tsvText, name, (format) => INNO_FORMATS.includes(format));
}

/** the VST3 rows of inputs/external-plugins.tsv for the installer `name` whatever their note: VST3, VST3(VST2 と同じ PE), VST3(ローダー). A test helper: extraction takes extractRows */
export function vst3Rows(tsvText, name) {
  return rowsOf(tsvText, name, (format) => VST3_FORMAT.test(format));
}

/** the rows that extraction takes for the installer `name`: its VST3, VST2 and shared core rows (see EXTRACT_FORMAT) */
export function extractRows(tsvText, name) {
  return rowsOf(tsvText, name, (format) => EXTRACT_FORMAT.test(format));
}

/** the installers of `group` in ci/external-extra.tsv: [{ group, slug, key, name }] (preserves full R2 key for nested paths) */
export function extraInstallers(tsvText, group) {
  return tsvText.split(/\r\n|\r|\n/).filter((ln) => ln !== '' && !ln.startsWith('#')).map((ln) => ln.split('\t'))
    .filter((c) => c[1] === group).map((c) => ({ group: c[1], slug: c[0], key: c[2], name: path.posix.basename(c[2]) }));
}

/** resolves the unique ci/artifacts.lock key whose basename is `name` (handles nested keys such as installers/Softube/...; fails closed if missing or ambiguous) */
export function lockKeyForName(lockText, name) {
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

/** whether `data` is the row's binary: its size and sha256 are the row's */
function isRowBinary(r, data) {
  return data.length === r.bytes && crypto.createHash('sha256').update(data).digest('hex') === r.sha256;
}

/**
 * the item of `names` (item paths; `data(i)` reads item i) that the row `r` names, with its data: the one item that names it, or, when several do (Sylenth1's
 * VST2 loader and its VST2 module have one folder shape), the one whose size and sha256 are the row's. Throws unless exactly one is left, so that nothing is taken out.
 */
function rowItem(r, names, data, exactDepth = false) {
  const hits = names.flatMap((name, i) => ((!exactDepth || r.path.split('/').length === name.split('/').length) && namesItem(r.path, name) ? [i] : []));
  if (hits.length === 1) return { i: hits[0], data: data(hits[0]) };
  const exact = hits.flatMap((i) => {
    const d = data(i);
    return isRowBinary(r, d) ? [{ i, data: d }] : [];
  });
  if (exact.length !== 1) throw new Error(`${r.plugin}: ${r.path} に当たる項目が ${hits.length} 件あり、大きさと sha256 で 1 件に絞れない（1 件でなければ取り出さない）`);
  return exact[0];
}

/** the binary of the row `r` from the item `item`, throws when its size or sha256 is not the row's */
function checkedBinary(r, item, data) {
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  if (data.length !== r.bytes || sha256 !== r.sha256) throw new Error(`${r.plugin}: ${r.path} の大きさか sha256 が inputs/external-plugins.tsv と違う`);
  return { plugin: r.plugin, base: path.posix.basename(item), data, sha256 };
}

/**
 * the binaries of the rows, each read by `read(item)` from the items `paths` of an installer (7-Zip's item paths): throws when a row names no item or more than
 * one, or when its size or sha256 is not the row's, so that nothing is taken out
 */
export function matchPathRows(rows, paths, read) {
  return rows.map((r) => {
    const { i, data } = rowItem(r, paths, (k) => read(paths[k]));
    return checkedBinary(r, paths[i], data);
  });
}

/**
 * the binary of each row, from `files` ([{ dest, data }] as innoFiles gives them): throws when a row names no file or more than one, or when its size or sha256
 * is not the row's, so that nothing is taken out
 */
export function matchRows(rows, files) {
  const names = files.map((f) => innoName(f.dest));
  return rows.map((r) => {
    const { i, data } = rowItem(r, names, (k) => files[k].data);
    return checkedBinary(r, names[i], data);
  });
}

/** the binaries of the rows, read from the Inno Setup installer `buf` (only the files of the rows are decoded) */
export function innoPlugins(buf, rows) {
  return matchRows(rows, innoFiles(buf, (dest) => rows.some((r) => namesItem(r.path, innoName(dest)))));
}

/** each binary written to out/<plugin>/<base> (the plugin's name in lower case, its other characters as "-"), and its line printed */
function writeBinaries(binaries, out) {
  for (const b of binaries) {
    const dest = path.join(out, b.plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), b.base);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, b.data);
    process.stdout.write(`${JSON.stringify({ plugin: b.plugin, path: b.base, bytes: b.data.length, sha256: b.sha256 })}\n`);
  }
}

/** the folder of a plugin's output: its name in lower case, its other characters as "-" */
const pluginDir = (plugin) => plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/**
 * the bundle folder of a VST3 row's path: its first .vst3 folder above the file ("Serum2.vst3" for "Serum2.vst3/Contents/x86_64-win/Serum2.vst3"), or null
 * for a module that is a file of its own (OTT.vst3, Massive XL's data/.../Massive XL.vst3)
 */
export function bundleOf(rowPath) {
  const segs = rowPath.split('/');
  const i = segs.findIndex((s, k) => k < segs.length - 1 && VST3.test(s));
  return i >= 0 ? segs.slice(0, i + 1).join('/') : null;
}

/**
 * the non-PE files below the bundles of `rows` (Issue #1936): [{ plugin, bundle, rel, data }], rel being the path below the bundle folder ("Contents/Resources/x.fxp").
 * `items` are [{ path, read() }] of the installer (its paths as rowItem names them). A row's bundle is the item prefix ending in .vst3 that namesItem
 * matches; exactly one such prefix must exist (fail closed). A relative path that leaves the bundle ('', '.', '..', ':' or '\') throws, so nothing is written.
 */
export function bundleResources(rows, items) {
  const found = new Map();
  for (const r of rows) {
    const bundle = bundleOf(r.path);
    if (bundle === null) continue;
    const prefixes = new Set();
    for (const { path: p } of items) {
      const segs = p.split('/');
      for (let i = 0; i < segs.length - 1; i++) {
        const prefix = segs.slice(0, i + 1).join('/');
        if (VST3.test(segs[i]) && namesItem(bundle, prefix)) prefixes.add(prefix);
      }
    }
    if (prefixes.size !== 1) throw new Error(`${r.plugin}: ${bundle} に当たるバンドルが ${prefixes.size} 件ある（1 件でなければ資源を取り出さない）`);
    const [prefix] = prefixes;
    for (const { path: p, read } of items) {
      if (!p.startsWith(`${prefix}/`)) continue;
      const data = read();
      if (isPe(data)) continue;
      const rel = p.slice(prefix.length + 1);
      if (rel.split('/').some((s) => s === '' || s === '.' || s === '..' || s.includes(':') || s.includes('\\'))) {
        throw new Error(`${r.plugin}: ${p} の相対パスがバンドルの外を指す（資源を取り出さない）`);
      }
      const key = `${r.plugin}\0${prefix}\0${rel}`;
      if (!found.has(key)) found.set(key, { plugin: r.plugin, bundle: path.posix.basename(prefix), rel, data });
    }
  }
  return [...found.values()];
}

/**
 * the bundle resources of one installer (the items of its rows' bundles, read as Inno Setup, NSIS or 7-Zip; a zip wrapping a single `.exe` is unwrapped up to
 * depth 1 as installerBinaries does); none when no row has a bundle folder
 */
export function installerResources(file, rows, depth = 0) {
  if (!rows.some((r) => bundleOf(r.path) !== null)) return [];
  if (!isZipHeader(file)) {
    if (isInnoSetupFile(file)) {
      const files = innoFiles(fs.readFileSync(file), (dest) => /\.vst3[\\/]/i.test(dest));
      return bundleResources(rows, files.map((f) => ({ path: innoName(f.dest), read: () => f.data })));
    }
    const nsis = nsisBlockFiles(file, () => true);
    if (nsis !== null) return bundleResources(rows, nsis.map((f) => ({ path: f.path, read: () => f.data })));
  }
  const list = sevenZipList(file);
  if (list.zip && depth >= 1) throw new Error('zip 内のネストした zip は最大深度 1 を超えるため拒否');
  if (list.zip && !rows.some((r) => list.files.some((p) => namesItem(r.path, p)))) {
    const exeEntry = singleZipExeEntry(list);
    return withExtractedZipExe(file, exeEntry, (innerFile) => installerResources(innerFile, rows, depth + 1));
  }
  return bundleResources(rows, list.files.map((p) => ({ path: p, read: () => sevenZipRead(file, p) })));
}

/**
 * the files of the binaries and of the bundle resources of an additional group, each once: { dest, plugin, path, data, sha256 } (a binary to
 * out/<plugin>/<base>, a resource to out/<plugin>/resources/<bundle>/<rel> with its folders kept). Two items for one file must have the same content,
 * or nothing is written: the same name from two installers is a conflict, not a replacement (Issue #1936)
 */
export function filesOf(binaries, resources, out) {
  const files = new Map();
  const add = (dest, file) => {
    const sha256 = crypto.createHash('sha256').update(file.data).digest('hex');
    const prev = files.get(dest);
    if (prev && prev.sha256 !== sha256) throw new Error(`${dest} に内容の違う取り出し物が 2 件ある（何も書かない）`);
    if (!prev) files.set(dest, { dest, ...file, sha256 });
  };
  for (const b of binaries) add(path.join(out, pluginDir(b.plugin), b.base), { plugin: b.plugin, path: b.base, data: b.data });
  for (const x of resources) {
    add(path.join(out, pluginDir(x.plugin), 'resources', x.bundle, ...x.rel.split('/')), { plugin: x.plugin, path: `${x.bundle}/${x.rel}`, data: x.data });
  }
  return [...files.values()];
}

/** each file of filesOf written, and its line printed */
function writeFiles(files) {
  for (const f of files) {
    fs.mkdirSync(path.dirname(f.dest), { recursive: true });
    fs.writeFileSync(f.dest, f.data);
    process.stdout.write(`${JSON.stringify({ plugin: f.plugin, path: f.path, bytes: f.data.length, sha256: f.sha256 })}\n`);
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
  writeBinaries(innoPlugins(fs.readFileSync(file), rows), out);
  return 0;
}

/**
 * the checked binaries of one installer, for the rows `rows` (extractRows). Inno and block NSIS are parsed directly;
 * zip archives wrapping a single `.exe` installer are unwrapped up to depth 1 (fail closed); other installers are read by their 7-Zip items.
 */
export function installerBinaries(file, rows, depth = 0) {
  if (!isZipHeader(file)) {
    if (isInnoSetupFile(file)) return rows.length ? innoPlugins(fs.readFileSync(file), rows) : [];
    const nsis = nsisBlockFiles(file);
    if (nsis !== null) return nsisPlugins(nsis, rows);
  }
  if (!rows.length) return [];
  const list = sevenZipList(file);
  if (list.zip && depth >= 1) throw new Error('zip 内のネストした zip は最大深度 1 を超えるため拒否');
  if (list.zip && !rows.some((r) => list.files.some((p) => namesItem(r.path, p)))) {
    const exeEntry = singleZipExeEntry(list);
    return withExtractedZipExe(file, exeEntry, (innerFile) => installerBinaries(innerFile, rows, depth + 1));
  }
  return matchPathRows(rows, list.files, (item) => sevenZipRead(file, item));
}

function nsisPlugins(files, rows) {
  const paths = files.map((f) => f.path);
  return rows.map((row) => {
    const { i, data } = rowItem(row, paths, (k) => files[k].data, true);
    return checkedBinary(row, paths[i], data);
  });
}

/**
 * the VST3 modules, VST2 modules and shared cores of the additional installers of `group`, written to out/<plugin>/ only when every row matches (and the bundle
 * resources to out/<plugin>/resources/): each installer is checked against ci/artifacts.lock first, then each row is matched and checked against its size and sha256.
 * An installer with no row fails the group, and an installer that yields fewer binaries than its rows fails it too; nothing is written before all pass (Issue #1936).
 */
export function extractExtra(group, out, {
  extraTsvPath = EXTRA_TSV,
  extraDir = EXTRA_DIR,
  lockPath = path.join(ROOT, 'ci/artifacts.lock'),
  pluginTsvPath = PLUGIN_TSV,
} = {}) {
  const installers = extraInstallers(fs.readFileSync(extraTsvPath, 'utf8'), group);
  if (installers.length === 0) throw new Error(`${group} は ci/external-extra.tsv に無い`);
  const tsv = fs.readFileSync(pluginTsvPath, 'utf8');
  const plans = installers.map(({ name }) => ({ name, rows: extractRows(tsv, name) }));
  const without = plans.find(({ rows }) => rows.length === 0);
  if (without) throw new Error(`${group}: ${without.name} に inputs/external-plugins.tsv の抽出対象の行が無い（installer ごとに行が無ければ何も取り出さない）`);
  const dir = path.join(extraDir, group);
  const lock = fs.readFileSync(lockPath, 'utf8');
  const checked = checkDir(installers.map(({ key }) => lockEntry(lock, key)), dir);
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const binaries = plans.flatMap(({ name, rows }) => {
    const got = installerBinaries(path.join(dir, name), rows);
    if (got.length !== rows.length) throw new Error(`${group}: ${name} は ${rows.length} 行のうち ${got.length} 件しか取り出せない（何も取り出さない）`);
    return got;
  });
  const resources = plans.flatMap(({ name, rows }) => installerResources(path.join(dir, name), rows));
  writeFiles(filesOf(binaries, resources, out));
  return 0;
}

/** writes each extracted binary to out/<plugin>/<base>, prints its JSON line, and appends its TSV row */
function emitBinary(plugin, b, out, rows) {
  const target = path.join(out, plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), path.posix.basename(b.path));
  fs.mkdirSync(path.dirname(target), { recursive: true });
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
  const rows = [];
  for (const b of bins) {
    const base = path.posix.basename(b.path);
    const plugin = base.slice(0, base.length - path.posix.extname(base).length);
    emitBinary(plugin, b, out, rows);
  }
  if (tsv) writeTsv(tsv, rows);
  return 0;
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
  if (!dir || !out) {
    process.stderr.write('usage: tools/external-inputs/extract.mjs DIR OUT [--lock FILE] [--tsv FILE]\n');
    return 64;
  }
  let entries;
  try {
    entries = externalEntries(fs.readFileSync(lock, 'utf8'), fs.readFileSync(LIST_FILE, 'utf8'));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  const checked = checkDir(entries, dir);
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const rows = [];
  const plugins = new Set();
  try {
    for (const e of entries) {
      const plugin = pluginName(e.used);
      for (const b of binariesOf(path.join(dir, e.name))) {
        emitBinary(plugin, b, out, rows);
        plugins.add(plugin);
      }
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  if (tsv) writeTsv(tsv, rows);
  return entries.every((e) => plugins.has(pluginName(e.used))) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
