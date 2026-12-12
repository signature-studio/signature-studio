#!/usr/bin/env node
// tools/external-inputs/extract.mjs DIR OUT [--lock FILE] [--tsv FILE] : takes the VST3 binaries out of the external plugin installers in DIR, and writes each one to OUT/<plugin>/.
// DIR's installers are first checked against the lock (as check.mjs does); nothing is taken out when a check fails. NSIS installers are read by 7-Zip (sevenzip.mjs),
// Inno Setup installers by inno.mjs. No installer is run. --tsv FILE writes the list (plugin, path, bytes, sha256, imports; TAB separated).
// Prints one JSON line per binary. Exit: 0 when every plugin gives a binary, 1 otherwise (or when a check fails), 64 for a usage error.
// tools/external-inputs/extract.mjs --inno FILE OUT : takes the VST3 and VST2 binaries of one Inno Setup installer (a version that inno.mjs reads: 5.5.7 (u), 6.1.0,
// 6.4.0.1 or 6.7.0) out of FILE, and writes each one to OUT/<plugin>/. FILE is checked against ci/artifacts.lock; each binary is checked against the size and sha256 of
// its row in inputs/external-plugins.tsv before anything is written (fail closed). Exit: 0 when every row gives a binary, 1 when a check fails, 64 for a usage error.
// tools/external-inputs/extract.mjs --extra GROUP OUT : takes the VST3 modules out of the additional installers of GROUP (ci/external-extra.tsv, read from
// lift/out-app/external-extra/GROUP/), and writes each one to OUT/<plugin>/. The rows are the VST3 rows (format VST3, VST3(...)) of inputs/external-plugins.tsv for each
// installer. An Inno Setup loader (isInnoSetupFile) is read as Inno Setup (inno.mjs: Valhalla Room 5.5.7, SublabXL 6.1.0, MAIM 6.4.0.1; a version it does not read is
// refused, not read by 7-Zip), and its rows name its files by innoName ({code:GetDir|VST3x64}\X.vst3 is code$GetDir$VST3x64/X.vst3). Any other (zip, NSIS, and
// InstallAware: Massive XL 2.0.1, whose archive inside has the item data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3) is read by its 7-Zip items. A row names an item when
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
import { isPe, peImports } from './pe.mjs';
import { sevenZipList, sevenZipRead } from './sevenzip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VST3 = /\.vst3$/i;
const PLUGIN_TSV = path.join(ROOT, 'inputs/external-plugins.tsv');
const EXTRA_TSV = path.join(ROOT, 'ci/external-extra.tsv');
const EXTRA_DIR = path.join(ROOT, 'lift/out-app/external-extra');
const PLUGIN_TSV_COLUMNS = 10;
const INNO_FORMATS = ['VST3', 'VST2'];
const VST3_FORMAT = /^VST3(\(|$)/;

/** the plugin name of a lock description: "Serum 2 2.1.5 (VST3)" -> "Serum 2" */
export function pluginName(used) {
  return used.replace(/ \(VST3\)$/, '').replace(/ \d[\d.]*$/, '');
}

/** the VST3 binaries of one installer: [{ path, data }], with the path under the VST3 folder (the install prefix left out) */
function binariesOf(file) {
  const list = sevenZipList(file);
  if (list.nsis) {
    return list.paths.filter((p) => VST3.test(p)).flatMap((p) => {
      const data = sevenZipRead(file, p);
      const i = p.toLowerCase().indexOf('/vst3/');
      return isPe(data) && i >= 0 ? [{ path: p.slice(i + '/vst3/'.length), data }] : [];
    });
  }
  return innoFiles(fs.readFileSync(file))
    .filter((f) => VST3.test(f.dest) && isPe(f.data))
    .map((f) => ({ path: f.dest.replace(/^\{[^}]*\}[\\/]/, '').replace(/\\/g, '/'), data: f.data }));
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

/** the VST3 rows of inputs/external-plugins.tsv for the installer `name` whatever their note: VST3, VST3(VST2 と同じ PE), VST3(ローダー) */
export function vst3Rows(tsvText, name) {
  return rowsOf(tsvText, name, (format) => VST3_FORMAT.test(format));
}

/** the file names of the installers of `group` in ci/external-extra.tsv (the base names of their keys) */
export function extraInstallers(tsvText, group) {
  return tsvText.split(/\r\n|\r|\n/).filter((ln) => ln !== '' && !ln.startsWith('#')).map((ln) => ln.split('\t'))
    .filter((c) => c[1] === group).map((c) => path.posix.basename(c[2]));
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
function rowIndex(r, names) {
  const hits = names.flatMap((name, i) => (namesItem(r.path, name) ? [i] : []));
  if (hits.length !== 1) throw new Error(`${r.plugin}: ${r.path} に当たる項目が ${hits.length} 件ある（1 件でなければ取り出さない）`);
  return hits[0];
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

/** each binary written to out/<plugin>/<base> (the plugin's name in lower case, its other characters as "-"), and its line printed */
function writeBinaries(binaries, out) {
  for (const b of binaries) {
    const dest = path.join(out, b.plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), b.base);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, b.data);
    process.stdout.write(`${JSON.stringify({ plugin: b.plugin, path: b.base, bytes: b.data.length, sha256: b.sha256 })}\n`);
  }
}

/** the VST3 and VST2 binaries of one Inno Setup installer (a version that inno.mjs reads), written to out/<plugin>/ only when each matches its row of the inventory */
function extractInno(file, out) {
  const name = path.basename(file);
  const checked = checkDir([lockEntry(fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8'), `installers/${name}`)], path.dirname(file));
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const rows = inventoryRows(fs.readFileSync(PLUGIN_TSV, 'utf8'), name);
  if (rows.length === 0) throw new Error(`${name} は inputs/external-plugins.tsv に無い`);
  writeBinaries(innoPlugins(fs.readFileSync(file), rows), out);
  return 0;
}

/**
 * the VST3 binaries of the rows of one installer: an Inno Setup loader (isInnoSetupFile) is read as Inno Setup, where a version inno.mjs does not read throws (it is
 * not handed to 7-Zip); any other installer is read by its 7-Zip items.
 */
export function installerBinaries(file, rows) {
  if (rows.length === 0) return [];
  if (isInnoSetupFile(file)) return innoPlugins(fs.readFileSync(file), rows);
  return matchPathRows(rows, sevenZipList(file).paths, (item) => sevenZipRead(file, item));
}

/**
 * the VST3 modules of the additional installers of `group` (ci/external-extra.tsv), written to out/<plugin>/ only when every row matches: each installer is
 * checked against ci/artifacts.lock first, then each row is matched and checked against its size and sha256 (nothing is written before all pass)
 */
function extractExtra(group, out) {
  const installers = extraInstallers(fs.readFileSync(EXTRA_TSV, 'utf8'), group);
  if (installers.length === 0) throw new Error(`${group} は ci/external-extra.tsv に無い`);
  const dir = path.join(EXTRA_DIR, group);
  const lock = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
  const checked = checkDir(installers.map((name) => lockEntry(lock, `installers/${name}`)), dir);
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const tsv = fs.readFileSync(PLUGIN_TSV, 'utf8');
  const binaries = installers.flatMap((name) => installerBinaries(path.join(dir, name), vst3Rows(tsv, name)));
  if (binaries.length === 0) throw new Error(`${group} の installer に VST3 の行が無い`);
  writeBinaries(binaries, out);
  return 0;
}

function main(argv) {
  const args = [...argv];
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
  for (const e of entries) {
    const plugin = pluginName(e.used);
    for (const b of binariesOf(path.join(dir, e.name))) {
      const target = path.join(out, plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), path.posix.basename(b.path));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, b.data);
      const row = {
        plugin, path: b.path, bytes: b.data.length,
        sha256: crypto.createHash('sha256').update(b.data).digest('hex'),
        imports: peImports(b.data).join(';'),
      };
      rows.push(row);
      plugins.add(plugin);
      process.stdout.write(`${JSON.stringify({ plugin, path: row.path, bytes: row.bytes, sha256: row.sha256 })}\n`);
    }
  }
  if (tsv) {
    const lines = ['plugin\tpath\tbytes\tsha256\timports', ...rows.map((r) => [r.plugin, r.path, r.bytes, r.sha256, r.imports].join('\t'))];
    fs.mkdirSync(path.dirname(tsv), { recursive: true });
    fs.writeFileSync(tsv, `${lines.join('\n')}\n`);
  }
  return entries.every((e) => plugins.has(pluginName(e.used))) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
