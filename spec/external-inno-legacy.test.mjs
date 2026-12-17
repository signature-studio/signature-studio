#!/usr/bin/env node
// spec/external-inno-legacy.test.mjs : tools/external-inputs/inno.mjs が Inno Setup 5.5.7 (u) のインストーラを読めることを確かめる。
// 実物は lift/out-app/external-extra/small の Valhalla Room 2.0.5 のインストーラ(大きさと SHA-256 を ci/artifacts.lock の行と照らす)。無いときは skip せず失敗する。
// 取り出した ValhallaRoom.vst3 と ValhallaRoom_x64.dll は inputs/external-plugins.tsv の行と、大きさ・SHA-256・import 表を照らす。
// 知らない版(ID が 5.5.6、ANSI 版の 5.5.7)は例外になる。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { innoFiles, innoVersion } from '../tools/external-inputs/inno.mjs';
import { innoPlugins, inventoryRows } from '../tools/external-inputs/extract.mjs';
import { isPe, peImports } from '../tools/external-inputs/pe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER_NAME = 'Setup Valhalla Room v2.0.5.exe';
const INSTALLER = path.join(ROOT, 'lift/out-app/external-extra/small', INSTALLER_NAME);
const LOCK_KEY = `installers/${INSTALLER_NAME}`;
const UNICODE_ID = 'Inno Setup Setup Data (5.5.7) (u)';
const SUPPORTED = 'Inno: setup data %ID% is not a supported version (6.7.0, 6.4.2, 6.4.2-xxhash, 6.4.0.1, 6.1.0, 6.0.0, 5.5.7)';
const TSV = path.join(ROOT, 'inputs/external-plugins.tsv');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const thrown = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e.message;
  }
};

if (!fs.existsSync(INSTALLER)) {
  failed++;
  console.log(`FAIL Valhalla Room のインストーラが無い(skip しない): ${INSTALLER}`);
} else {
  const buf = fs.readFileSync(INSTALLER);
  const lock = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8').split('\n').map((ln) => ln.split('\t')).find((c) => c[0] === LOCK_KEY);
  ok('インストーラの大きさと SHA-256 は ci/artifacts.lock の行と一致する', [buf.length, sha256(buf)], lock ? [Number(lock[1]), lock[2]] : 'no lock row');
  ok('innoVersion は Valhalla Room のインストーラを 5.5.7 と判定する', innoVersion(buf), '5.5.7');

  const files = innoFiles(buf);
  ok('innoFiles は 5.5.7 の全 217 件を、SHA-1 の照合を通して返す', files.length, 217);
  ok('ValhallaRoom.vst3 は 1 件だけ取り出せる', files.filter((f) => /ValhallaRoom\.vst3$/i.test(f.dest)).length, 1);

  const text = fs.readFileSync(TSV, 'utf8');
  const tsvRows = text.split('\n').map((ln) => ln.split('\t')).filter((c) => c[0] === 'Valhalla Room');
  const bins = innoPlugins(buf, inventoryRows(text, INSTALLER_NAME));
  ok('Valhalla Room の VST3・VST2 は、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.base, b.data.length, b.sha256]), tsvRows.map((c) => [path.posix.basename(c[3]), Number(c[4]), c[9]]));
  ok('取り出した VST3 は PE で、import 表は TSV の行と一致する', [isPe(bins[0].data), peImports(bins[0].data).join(';')], [true, tsvRows[0][6].toLowerCase()]);

  const older = Buffer.from(buf.toString('latin1').replaceAll(UNICODE_ID, 'Inno Setup Setup Data (5.5.6) (u)'), 'latin1');
  ok('知らない版(ID が 5.5.6)は例外になる', thrown(() => innoFiles(older)), SUPPORTED.replace('%ID%', 'Inno Setup Setup Data (5.5.6) (u)'));
  const ansi = Buffer.from(buf.toString('latin1').replaceAll(UNICODE_ID, 'Inno Setup Setup Data (5.5.7)\0\0\0\0'), 'latin1');
  ok('ANSI 版(ID に (u) が無い 5.5.7)は例外になる', thrown(() => innoFiles(ansi)), SUPPORTED.replace('%ID%', 'Inno Setup Setup Data (5.5.7)'));
}

process.exitCode = failed ? 1 : 0;
