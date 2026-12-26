#!/usr/bin/env node
// Issue #1379: the SizeOfImage of each plugin DLL of the installer, the input of the layout test of ss-build (plugins.rs). Usage:
//   node tools/plugin-layout/image-sizes.mjs > inputs/plugin-image-sizes.tsv
// Input: inputs/plugin-classes.tsv (the installer's DLLs: path, size, SHA-256) and the installer's trees lift/out-app/host (extracted by
// app/scripts/extract-installer.mjs; not committed), lift/out-app/host-extra/resources and lift/out-app/host-extra/plugins (extracted by
// tools/harness/extract-resources.sh). The DLLs of the trees are matched by SHA-256 with the rows; a row without a DLL of the trees is left out
// (the VFX folders are not extracted; the layout test reads only the plan's folders and says so when a row it needs is missing).
// Issue #2678: the Shared\ffmpeg\x64\ DLLs of inputs/installer-files.tsv are rows too, and they are required: one of them that the tree does not have
// stops the script (exit 1) instead of being left out, so the closure of ILVideo_x64.dll is measured whole.
// Issue #2741: the required rows are looked for in lift/out-app/host-extra/resources too, after host (the installer's Shared\ffmpeg\x64\ DLLs are
// extracted there).
// Issue #3139: then every row is looked for in lift/out-app/host-extra/plugins (the built-in plugins' DLLs of ci/plugin-builtin-prefixes.txt, extracted
// there). The trees are searched in the order host, host-extra/resources (required rows only), host-extra/plugins; a tree that is absent is skipped, and
// the output gains a row only where host lacks its DLL and a later tree has it.
// Issue #2894: first extract the locked external installers with
//   node tools/external-inputs/extract.mjs lift/out-app/external lift/out-app/external-vst3
// Vital and OTT (Issue #2949) are measured from that staging tree, with the file size, SHA-256 and SizeOfImage from inputs/external-plugins.tsv.
// Output (stdout): one row per matched DLL: SHA-256, file size, SizeOfImage (the PE optional header), the installer path, and the optional
// header magic (0x20b PE32+, 0x10b PE32: ss-build's built-in rows take the PE32+ ones only, plugins.rs).
// Nothing is written except stdout. Exit code 0 on success, 1 when a matched file is not a PE or a required DLL is not in the tree, 2 on a usage error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 2) {
  process.stderr.write('usage: node tools/plugin-layout/image-sizes.mjs > inputs/plugin-image-sizes.tsv\n');
  process.exit(2);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const host = join(root, 'lift', 'out-app', 'host');
const hostExtra = join(root, 'lift', 'out-app', 'host-extra', 'resources');
const hostPlugins = join(root, 'lift', 'out-app', 'host-extra', 'plugins');
const externalStage = join(root, 'lift', 'out-app', 'external-vst3');
const rows = fs.readFileSync(join(root, 'inputs', 'plugin-classes.tsv'), 'utf8').replace(/\r\n/g, '\n').split('\n').slice(1).filter((l) => l !== '').map((l) => {
  const f = l.split('\t');
  return { guest: f[0], size: Number(f[1]), sha: f[2], required: false };
});
rows.push(...fs.readFileSync(join(root, 'inputs', 'installer-files.tsv'), 'utf8').replace(/\r\n/g, '\n').split('\n').map((l) => l.split('\t')).filter((f) => f[0].startsWith('Shared\\ffmpeg\\x64\\') && f[0].toLowerCase().endsWith('.dll')).map((f) => ({ guest: f[0], size: Number(f[1]), sha: f[2], required: true })));
// The external VST3 modules (Issue #1838, #2949): each row of inputs/external-plugins.tsv, with its staged file (external-vst3/<plugin>/<guest>).
const externals = ['Vital', 'OTT'].map((name) => {
  const inventory = fs.readFileSync(join(root, 'inputs', 'external-plugins.tsv'), 'utf8').split(/\r?\n/)
    .map((line) => line.split('\t'))
    .filter(([plugin, , format, guest]) => plugin === name && format === 'VST3' && guest.toLowerCase().endsWith('.vst3'));
  if (inventory.length !== 1) throw new Error(`image-sizes: expected one ${name} VST3 inventory row`);
  const [, , , guest, size, image, , , , sha] = inventory[0];
  return { name, file: join(externalStage, name.toLowerCase(), guest), image, row: { guest, size: Number(size), sha, required: true } };
});
const bySize = new Map();
for (const r of rows) {
  if (!bySize.has(r.size)) bySize.set(r.size, []);
  bySize.get(r.size).push(r);
}

/** the SizeOfImage of a PE32 or PE32+ file (the optional header's SizeOfImage is at +56 in both), or an error text */
function sizeOfImage(data) {
  if (data.length < 0x40 || data.readUInt16LE(0) !== 0x5a4d) return 'not a PE file (no MZ)';
  const e = data.readUInt32LE(0x3c);
  if (data.toString('latin1', e, e + 4) !== 'PE\0\0') return 'not a PE file (no PE signature)';
  const opt = e + 24;
  if (opt + 60 > data.length || data.readUInt16LE(e + 20) < 60) return 'truncated optional header';
  if (data.readUInt16LE(opt) !== 0x20b && data.readUInt16LE(opt) !== 0x10b) return 'not a PE file (no optional header magic)';
  return data.readUInt32LE(opt + 56);
}

/** the optional header magic of a PE file whose SizeOfImage sizeOfImage read: 0x20b (PE32+) or 0x10b (PE32), as the table writes it */
function magicOf(data) {
  return `0x${data.readUInt16LE(data.readUInt32LE(0x3c) + 24).toString(16)}`;
}

function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.dll')) yield p;
  }
}

const found = new Map();
for (const [dir, wanted] of [[host, () => true], [hostExtra, (r) => r.required], [hostPlugins, () => true]]) {
  if (!fs.existsSync(dir)) continue;
  for (const p of files(dir)) {
    const size = fs.statSync(p).size;
    const cands = (bySize.get(size) ?? []).filter(wanted);
    if (!cands.length) continue;
    const data = fs.readFileSync(p);
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    const hit = cands.find((r) => r.sha === sha);
    if (!hit || found.has(sha)) continue;
    const image = sizeOfImage(data);
    if (typeof image !== 'number') {
      process.stderr.write(`image-sizes: ${hit.guest}: ${image}\n`);
      process.exit(1);
    }
    found.set(sha, { size, image, magic: magicOf(data), guest: hit.guest });
  }
}

for (const e of externals) {
  if (!fs.existsSync(e.file)) throw new Error(`image-sizes: missing ${e.file}; extract the locked external installers first`);
  const data = fs.readFileSync(e.file);
  if (data.length !== e.row.size || crypto.createHash('sha256').update(data).digest('hex') !== e.row.sha) {
    throw new Error(`image-sizes: ${e.row.guest} does not match the inventory size and SHA-256`);
  }
  const measured = sizeOfImage(data);
  if (typeof measured !== 'number' || String(measured) !== e.image) {
    throw new Error(`image-sizes: ${e.row.guest}: PE SizeOfImage ${measured}; inventory ${e.image}`);
  }
  rows.push(e.row);
  found.set(e.row.sha, { size: e.row.size, image: measured, magic: magicOf(data), guest: e.row.guest });
}

const missing = rows.filter((r) => !found.has(r.sha));
const absent = missing.filter((r) => r.required);
if (absent.length) {
  for (const r of absent) process.stderr.write(`image-sizes: required DLL is not in the tree: ${r.guest}\n`);
  process.exit(1);
}
for (const r of missing) process.stderr.write(`image-sizes: left out (no DLL of the tree): ${r.guest}\n`);
process.stdout.write('sha256\tsize\tSizeOfImage\tguest\tmagic\n');
for (const r of rows) {
  const f = found.get(r.sha);
  if (!f) continue;
  process.stdout.write(`${r.sha}\t${f.size}\t${f.image}\t${r.guest}\t${f.magic}\n`);
}
