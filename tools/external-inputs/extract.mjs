#!/usr/bin/env node
// tools/external-inputs/extract.mjs DIR OUT [--lock FILE] [--tsv FILE] : takes the VST3 binaries out of the external plugin installers in DIR, and writes each one to OUT/<plugin>/.
// DIR's installers are first checked against the lock (as check.mjs does); nothing is taken out when a check fails. NSIS installers are read by 7-Zip (sevenzip.mjs),
// Inno Setup installers by inno.mjs. No installer is run. --tsv FILE writes the list (plugin, path, bytes, sha256, imports; TAB separated).
// Prints one JSON line per binary. Exit: 0 when every plugin gives a binary, 1 otherwise (or when a check fails), 64 for a usage error.
// tools/external-inputs/extract.mjs --inno FILE OUT : takes the VST3 and VST2 binaries of one Inno Setup 5.5.7 (u) or 6.1.0 installer (the Valhalla Room or the SublabXL
// installer) out of FILE, and writes each one to OUT/<plugin>/. FILE is checked against ci/artifacts.lock; each binary is checked against the size and sha256 of its row in
// inputs/external-plugins.tsv before anything is written (fail closed). Exit: 0 when every row gives a binary, 1 when a check fails, 64 for a usage error.
// tools/external-inputs/extract.mjs --extra GROUP OUT : takes the VST3 modules out of the additional installers of GROUP (ci/external-extra.tsv, read from
// lift/out-app/external-extra/GROUP/), and writes each one to OUT/<plugin>/. The rows are the VST3 rows of inputs/external-plugins.tsv for each installer: the
// row's path is an item of the installer's 7-Zip listing. Massive XL 2.0.1 is an InstallAware installer (7z -slt: Type = PE for the installer, and Type = 7z for
// the archive inside it, Path = [0], whose items include data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3), so its items are read by their paths, not by the NSIS
// /vst3/ rule. Each installer is checked against ci/artifacts.lock first, and nothing is written unless every row matches (fail closed).
// Exit: 0 when every row gives a binary, 1 when a check fails, 64 for a usage error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDir, externalEntries, LIST_FILE, lockEntry } from './check.mjs';
import { innoFiles, innoVersion } from './inno.mjs';
import { isPe, peImports } from './pe.mjs';
import { sevenZipList, sevenZipRead } from './sevenzip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VST3 = /\.vst3$/i;
const PLUGIN_TSV = path.join(ROOT, 'inputs/external-plugins.tsv');
const EXTRA_TSV = path.join(ROOT, 'ci/external-extra.tsv');
const EXTRA_DIR = path.join(ROOT, 'lift/out-app/external-extra');
const PLUGIN_TSV_COLUMNS = 10;
const INNO_FORMATS = ['VST3', 'VST2'];
const INNO_ENTRY_VERSIONS = ['5.5.7', '6.1.0'];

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

/** the rows of inputs/external-plugins.tsv for the installer `name` (its VST3 and VST2 rows): the path column is code$<constant>/<base> */
export function inventoryRows(tsvText, name) {
  return pluginLines(tsvText).filter((c) => c[1] === name && INNO_FORMATS.includes(c[2])).map((c) => {
    const m = /^code\$([^/]+)\/([^/]+)$/.exec(c[3]);
    if (!m) throw new Error(`${c[0]} の PE の相対パスが code$<定数>/<名前> の形ではない`);
    return { plugin: c[0], constant: m[1], base: m[2], bytes: Number(c[4]), sha256: c[9] };
  });
}

/** the VST3 rows of inputs/external-plugins.tsv for the installer `name`: the path column is the PE's path inside the installer (a 7-Zip item path) */
export function vst3Rows(tsvText, name) {
  return pluginLines(tsvText).filter((c) => c[1] === name && c[2] === 'VST3').map((c) => ({ plugin: c[0], path: c[3], bytes: Number(c[4]), sha256: c[9] }));
}

/** the file names of the installers of `group` in ci/external-extra.tsv (the base names of their keys) */
export function extraInstallers(tsvText, group) {
  return tsvText.split(/\r\n|\r|\n/).filter((ln) => ln !== '' && !ln.startsWith('#')).map((ln) => ln.split('\t'))
    .filter((c) => c[1] === group).map((c) => path.posix.basename(c[2]));
}

/**
 * the binaries of the rows, each read by `read(item)` from the items `paths` of an installer: throws when a row's item is not in `paths`, or when its size or
 * sha256 is not the row's, so that nothing is taken out
 */
export function matchPathRows(rows, paths, read) {
  return rows.map((r) => {
    if (!paths.includes(r.path)) throw new Error(`${r.plugin}: ${r.path} が installer に無い`);
    const data = read(r.path);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    if (data.length !== r.bytes || sha256 !== r.sha256) throw new Error(`${r.plugin}: ${r.path} の大きさか sha256 が inputs/external-plugins.tsv と違う`);
    return { plugin: r.plugin, base: path.posix.basename(r.path), data, sha256 };
  });
}

const rowDest = (r) => `{code:${r.constant}}/${r.base}`;
/** a destination as inputs/external-plugins.tsv names it: "/" for "\", and "$" for the "|" of a constant ({code:GetDir|VST3x64} is code$GetDir$VST3x64) */
const tsvDest = (dest) => dest.replace(/\\/g, '/').replace(/\|/g, '$');

/**
 * the binary of each row, from `files` ([{ dest, data }] as innoFiles gives them): throws when one is missing, or when its size or sha256 is not the row's,
 * so that nothing is taken out
 */
export function matchRows(rows, files) {
  return rows.map((r) => {
    const f = files.find((x) => tsvDest(x.dest) === rowDest(r));
    if (!f) throw new Error(`${r.plugin}: ${r.base} が installer に無い`);
    const sha256 = crypto.createHash('sha256').update(f.data).digest('hex');
    if (f.data.length !== r.bytes || sha256 !== r.sha256) throw new Error(`${r.plugin}: ${r.base} の大きさか sha256 が inputs/external-plugins.tsv と違う`);
    return { plugin: r.plugin, base: r.base, data: f.data, sha256 };
  });
}

/** the binaries of the rows, read from the Inno Setup installer `buf` (only the files of the rows are decoded) */
export function innoPlugins(buf, rows) {
  return matchRows(rows, innoFiles(buf, (dest) => rows.some((r) => tsvDest(dest) === rowDest(r))));
}

/** the VST3 and VST2 binaries of one Inno Setup 5.5.7 (u) or 6.1.0 installer, written to out/<plugin>/ only when each matches its row of the inventory */
function extractInno(file, out) {
  const name = path.basename(file);
  const checked = checkDir([lockEntry(fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8'), `installers/${name}`)], path.dirname(file));
  if (!checked.ok) {
    process.stdout.write(`${JSON.stringify(checked)}\n`);
    return 1;
  }
  const data = fs.readFileSync(file);
  const version = innoVersion(data);
  if (!INNO_ENTRY_VERSIONS.includes(version)) throw new Error(`Inno Setup ${version} の installer は、この入口の対象（5.5.7 (u)・6.1.0）ではない`);
  const rows = inventoryRows(fs.readFileSync(PLUGIN_TSV, 'utf8'), name);
  if (rows.length === 0) throw new Error(`${name} は inputs/external-plugins.tsv に無い`);
  const binaries = innoPlugins(data, rows);
  for (const b of binaries) {
    const dest = path.join(out, b.plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), b.base);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, b.data);
    process.stdout.write(`${JSON.stringify({ plugin: b.plugin, path: b.base, bytes: b.data.length, sha256: b.sha256 })}\n`);
  }
  return 0;
}

/**
 * the VST3 modules of the additional installers of `group` (ci/external-extra.tsv), written to out/<plugin>/ only when every row matches: each installer is
 * checked against ci/artifacts.lock first, then each row's item is read and checked against its size and sha256 (nothing is written before all pass)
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
  const binaries = installers.flatMap((name) => {
    const file = path.join(dir, name);
    return matchPathRows(vst3Rows(tsv, name), sevenZipList(file).paths, (item) => sevenZipRead(file, item));
  });
  if (binaries.length === 0) throw new Error(`${group} の installer に VST3 の行が無い`);
  for (const b of binaries) {
    const dest = path.join(out, b.plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), b.base);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, b.data);
    process.stdout.write(`${JSON.stringify({ plugin: b.plugin, path: b.base, bytes: b.data.length, sha256: b.sha256 })}\n`);
  }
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
