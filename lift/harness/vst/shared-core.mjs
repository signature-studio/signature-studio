#!/usr/bin/env node
// lift/harness/vst/shared-core.mjs ZIP OUT_DIR [--tsv FILE] : takes the shared core of the Kilohearts plugins (HeartCore.core_64, which the VST3 shim loads with LoadLibrary) out of the Kilohearts installer zip, and writes it to OUT_DIR/HeartCore.core_64.
// The chain inside the zip: payload.dat (a zip), which holds windows.zip/<item> (a zip), which holds HeartCore.core_64. 7-Zip (7z) extracts the first two steps into a temporary folder under OUT_DIR, which is removed after; the core itself is read into memory.
// Checked on the real installer (Kilohearts Offline Installer.zip, 3833108300 B): payload.dat holds windows.zip/1ccb1df8c8f10745, and HeartCore.core_64 is at its root (no windows/ folder; the windows/ in the PE path of inputs/external-plugins.tsv is the installed layout). The listing: `7z l -slt` of that windows.zip item gives `Path = HeartCore.core_64`, `Size = 76642304`.
// The file is checked against the HeartCore row of inputs/external-plugins.tsv (size, then SHA-256) before it is written: nothing is written when a check fails. Prints one JSON line. Exit: 0 written, 1 a step or a check failed, 64 usage error.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sevenZipList, sevenZipRead } from '../../../tools/external-inputs/sevenzip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const TSV_FILE = path.join(ROOT, 'inputs/external-plugins.tsv');
export const CORE_NAME = 'HeartCore.core_64';
const MAX_BUFFER = 1 << 30;

/** the HeartCore row of inputs/external-plugins.tsv: { bytes, sha256 } (the columns 大きさ and sha256) */
export function sharedCoreRow(tsvText) {
  const row = tsvText.split(/\r\n|\r|\n/).map((ln) => ln.split('\t')).find((c) => c[0].startsWith('HeartCore('));
  if (!row) throw new Error('inputs/external-plugins.tsv に HeartCore の行が無い');
  const bytes = Number(row[4]);
  if (!Number.isInteger(bytes) || bytes <= 0 || !/^[0-9a-f]{64}$/.test(row[9] ?? '')) throw new Error('HeartCore の行の大きさまたは sha256 が不正');
  return { bytes, sha256: row[9] };
}

/** the one file of `files` that `test` accepts; another count is an error */
function pickOne(files, test, what) {
  const hit = files.filter(test);
  if (hit.length !== 1) throw new Error(`${what}: ${hit.length} 件(1 件だけを要する)`);
  return hit[0];
}

/** writes the item `item` of `archive` under `dir` (7z x keeps the item's path) and returns the written file's path */
function extractItem(archive, item, dir) {
  execFileSync('7z', ['x', '-y', '-bd', `-o${dir}`, '--', archive, item], { maxBuffer: MAX_BUFFER, stdio: ['ignore', 'ignore', 'pipe'] });
  return path.join(dir, item);
}

/** the shared core out of the installer zip, written to OUT_DIR/HeartCore.core_64 when its size and SHA-256 are those of `row` */
export function extractSharedCore(zip, outDir, row) {
  const tmp = path.join(outDir, `.tmp-shared-core-${process.pid}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const payload = pickOne(sevenZipList(zip).paths, (p) => p === 'payload.dat', 'Kilohearts の zip');
    const payloadFile = extractItem(zip, payload, path.join(tmp, 'a'));
    const wins = pickOne(sevenZipList(payloadFile).paths, (p) => p.startsWith('windows.zip/'), 'payload.dat');
    const winsFile = extractItem(payloadFile, wins, path.join(tmp, 'b'));
    fs.rmSync(path.join(tmp, 'a'), { recursive: true, force: true }); // payload.dat は 3.8 GB あるので、用が済んだら消す
    const core = pickOne(sevenZipList(winsFile).paths, (p) => p === CORE_NAME, 'windows.zip');
    const data = sevenZipRead(winsFile, core);
    if (data.length !== row.bytes) throw new Error(`${CORE_NAME}: 大きさが違う(${data.length} B。期待 ${row.bytes} B)`);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    if (sha256 !== row.sha256) throw new Error(`${CORE_NAME}: SHA-256 が違う`);
    fs.writeFileSync(path.join(outDir, CORE_NAME), data);
    return { ok: true, name: CORE_NAME, bytes: data.length, sha256 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main(argv) {
  const args = [...argv];
  let tsv = TSV_FILE;
  const at = args.indexOf('--tsv');
  if (at >= 0) {
    tsv = args[at + 1];
    args.splice(at, 2);
  }
  const [zip, outDir] = args;
  if (!zip || !outDir || tsv === undefined) {
    process.stderr.write('usage: lift/harness/vst/shared-core.mjs ZIP OUT_DIR [--tsv FILE]\n');
    return 64;
  }
  try {
    const row = sharedCoreRow(fs.readFileSync(tsv, 'utf8'));
    fs.mkdirSync(outDir, { recursive: true });
    process.stdout.write(`${JSON.stringify(extractSharedCore(zip, outDir, row))}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
