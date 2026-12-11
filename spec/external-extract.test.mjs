#!/usr/bin/env node
// spec/external-extract.test.mjs : tools/external-inputs の取り出しのツール(crc32・lzma2・pluginName・inno・pe・照合・7-Zip の項目)を確かめる。
// 実物が在るときは、それとも照らす: lift/out-app/external の Vital のインストーラ(Inno Setup 6.7.0)と、lift/out-app/external-extra/massive-xl の Massive XL のインストーラ
// (InstallAware の PE。7z の項目に VST3 が在る)。無いときは skip する。ただし Massive XL のインストーラが無いときは、GITHUB_ACTIONS が true なら失敗させる
// (この受け入れは massive-xl を読み取り専用で復元した作業者だけが走らせる。空振りの合格にしない)。SublabXL と MAIM は spec/external-inno-small.test.mjs で確かめる。
// 終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDir, lockEntry } from '../tools/external-inputs/check.mjs';
import { crc32, innoFiles, innoVersion } from '../tools/external-inputs/inno.mjs';
import { lzma2Decode } from '../tools/external-inputs/lzma2.mjs';
import { extraInstallers, inventoryRows, matchPathRows, matchRows, pluginName, vst3Rows } from '../tools/external-inputs/extract.mjs';
import { isPe, peImports } from '../tools/external-inputs/pe.mjs';
import { sevenZipList, sevenZipRead } from '../tools/external-inputs/sevenzip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const threw = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

ok('crc32 は標準の CRC-32(123456789 で 0xCBF43926)', crc32(Buffer.from('123456789')), 0xcbf43926);

const stored = Buffer.concat([
  Buffer.from([0x18]),
  Buffer.from([0x01, 0x00, 0x02]), Buffer.from('abc'),
  Buffer.from([0x02, 0x00, 0x01]), Buffer.from('de'),
  Buffer.from([0x00]),
]);
ok('lzma2: 非圧縮のチャンク(1・2)を並べて展開する', lzma2Decode(stored).toString('latin1'), 'abcde');
ok('lzma2: 制御バイトが不正なら例外', (() => {
  try {
    lzma2Decode(Buffer.from([0x18, 0x03, 0x00]));
    return 'no error';
  } catch (e) {
    return e.message;
  }
})(), 'LZMA2: bad control byte 3');

ok('pluginName は lock の説明から版の数字を除く', ['Serum 2 2.1.5 (VST3)', 'OTT 1.37 (VST3)', 'Vital (VST3)'].map(pluginName), ['Serum 2', 'OTT', 'Vital']);

/** a PE32+ image of one section whose import table names `dll` (or none) */
function synthPe(dll) {
  const b = Buffer.alloc(0x400);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(1, 0x86);
  b.writeUInt16LE(0xf0, 0x94);
  b.writeUInt16LE(0x20b, 0x98);
  b.writeUInt32LE(0x1000, 0x110);
  b.writeUInt32LE(40, 0x114);
  const s = 0x188;
  b.writeUInt32LE(0x200, s + 8);
  b.writeUInt32LE(0x1000, s + 12);
  b.writeUInt32LE(0x200, s + 16);
  b.writeUInt32LE(0x200, s + 20);
  b.writeUInt32LE(0x1100, 0x200 + 12);
  b.write(`${dll}\0`, 0x300, 'latin1');
  return b;
}
ok('isPe は MZ と PE\\0\\0 を見る', [isPe(synthPe('x.dll')), isPe(Buffer.from('MZ'))], [true, false]);
ok('peImports は import 表の DLL 名を小文字で返す', peImports(synthPe('KERNEL32.dll')), ['kernel32.dll']);
const none = synthPe('x.dll');
none.writeUInt32LE(0, 0x110);
ok('peImports は import 表の無い PE では空', peImports(none), []);

const tsvFile = path.join(ROOT, 'inputs/external-plugins.tsv');
const SUBLAB = 'SublabXL-Installer-v1.0.0.exe';
const innoFile = path.join(ROOT, 'lift/out-app/external/VitalInstaller.exe');
if (!fs.existsSync(innoFile)) {
  console.log('skip Vital のインストーラが無いので、innoFiles は試さない');
} else {
  const buf = fs.readFileSync(innoFile);
  ok('innoVersion は Vital のインストーラを 6.7.0 と判定する', innoVersion(buf), '6.7.0');
  const files = innoFiles(buf);
  ok('innoFiles は Vital の 6 件を、SHA-256 の照合を通して返す', files.map((f) => f.dest), [
    '{app}\\Vital.exe', '{code:GetVST3Dir}\\Vital.vst3', '{code:GetVST64Dir}\\Vital.dll', '{code:GetCLAPDir}\\Vital.clap',
    '{app}\\stub\\vc_redist.x64.exe', '{app}\\installer_icon.ico',
  ]);
  const v3 = files.find((f) => f.dest === '{code:GetVST3Dir}\\Vital.vst3');
  ok('Vital.vst3 は PE で、Authenticode の署名と同じ SHA-256 を持つ', [isPe(v3.data), sha256(v3.data)], [true, 'a622a2c99b4066cd7945a4ab9bbdd698e7632a30702f6f0a7ccbf26a56b576e1']);
}

if (fs.existsSync(tsvFile)) {
  const text = fs.readFileSync(tsvFile, 'utf8');
  const head = text.split(/\r?\n/)[0].split('\t');
  ok('inputs/external-plugins.tsv は見出しが sha256 で終わる 10 列', [head.length, head[9]], [10, 'sha256']);
  const hashes = text.split(/\r?\n/).slice(1).filter((ln) => ln !== '').map((ln) => ln.split('\t')[9]);
  ok('inputs/external-plugins.tsv の sha256 列は全行が 64 桁の 16 進', hashes.every((h) => /^[0-9a-f]{64}$/.test(h)), true);
  ok('inputs/external-plugins.tsv の SublabXL は VST3・VST2 の 2 行を、この順で持つ', inventoryRows(text, SUBLAB).map((r) => [r.plugin, r.base, r.bytes, r.sha256]), [
    ['SublabXL', 'SubLabXL.vst3', 68775936, '9ca22d3e0ca3e7ef0c8289bb2df32e2de65a66b13e18f99e5815e3c8eeb32652'],
    ['SublabXL', 'SubLabXL.dll', 68637184, '3846b60083b7c0239da6bff1abd4a32ee7f19b397d7b4349ced122b000658dc8'],
  ]);
} else {
  console.log('skip inputs/external-plugins.tsv が無い');
}

const synthData = Buffer.from('synthetic plugin bytes');
const synthFiles = [{ dest: '{code:GetVST3_64Dir}\\SubLabXL.vst3', data: synthData }];
const synthRow = (over) => ({ plugin: 'SublabXL', constant: 'GetVST3_64Dir', base: 'SubLabXL.vst3', bytes: synthData.length, sha256: sha256(synthData), ...over });
ok('matchRows は行どおりの file なら、その binary を返す', matchRows([synthRow({})], synthFiles).map((b) => [b.base, b.sha256]), [['SubLabXL.vst3', sha256(synthData)]]);
ok('matchRows は sha256 が違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ sha256: '0'.repeat(64) })], synthFiles)), true);
ok('matchRows は大きさが違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ bytes: synthData.length + 1 })], synthFiles)), true);
ok('matchRows は行の file が installer に無ければ例外', threw(() => matchRows([synthRow({ base: 'Other.vst3' })], synthFiles)), true);

const MASSIVE = 'Massive XL 2.0.1 Setup PC.exe';
const MASSIVE_VST3 = 'data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3';
const MASSIVE_SHA = '2dd57547fb73f49d432c685387a72ae5619e1155de534579244fbc34ebd71659';
const pluginText = fs.readFileSync(tsvFile, 'utf8');
const extraText = fs.readFileSync(path.join(ROOT, 'ci/external-extra.tsv'), 'utf8');
ok('extraInstallers は ci/external-extra.tsv の massive-xl の installer を、その file 名で返す', extraInstallers(extraText, 'massive-xl'), [MASSIVE]);
ok('extraInstallers は無い group では空', extraInstallers(extraText, 'no-such-group'), []);
ok('vst3Rows は Massive XL の VST3 の 1 行だけを、PE の相対パス・大きさ・sha256 で返す(共有コアの DLL の行は除く)', vst3Rows(pluginText, MASSIVE).map((r) => [r.plugin, r.path, r.bytes, r.sha256]), [
  ['Massive XL', MASSIVE_VST3, 92751856, MASSIVE_SHA],
]);

const massiveData = Buffer.from('synthetic massive bytes');
const massiveRow = (over) => ({ plugin: 'Massive XL', path: MASSIVE_VST3, bytes: massiveData.length, sha256: sha256(massiveData), ...over });
const massiveRead = () => massiveData;
ok('matchPathRows は行どおりの item なら、その binary を返す', matchPathRows([massiveRow({})], [MASSIVE_VST3], massiveRead).map((b) => [b.base, b.sha256]), [['Massive XL.vst3', sha256(massiveData)]]);
ok('matchPathRows は item が installer に無ければ例外', threw(() => matchPathRows([massiveRow({})], ['data/other.vst3'], massiveRead)), true);
ok('matchPathRows は sha256 が違えば例外（何も取り出さない）', threw(() => matchPathRows([massiveRow({ sha256: '0'.repeat(64) })], [MASSIVE_VST3], massiveRead)), true);
ok('matchPathRows は大きさが違えば例外（何も取り出さない）', threw(() => matchPathRows([massiveRow({ bytes: massiveData.length + 1 })], [MASSIVE_VST3], massiveRead)), true);

const massiveDir = path.join(ROOT, 'lift/out-app/external-extra/massive-xl');
const massiveFile = path.join(massiveDir, MASSIVE);
if (!fs.existsSync(massiveFile)) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    failed++;
    console.log(`FAIL ${MASSIVE} が無い（GITHUB_ACTIONS では空振りの合格にしない）`);
  } else {
    console.log(`skip ${MASSIVE} が無いので、Massive XL の取り出しを試さない`);
  }
} else {
  const lock = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
  ok('Massive XL のインストーラは ci/artifacts.lock の大きさと sha256 のとおり', checkDir([lockEntry(lock, `installers/${MASSIVE}`)], massiveDir).ok, true);
  const bins = matchPathRows(vst3Rows(pluginText, MASSIVE), sevenZipList(massiveFile).paths, (item) => sevenZipRead(massiveFile, item));
  ok('Massive XL の VST3 は PE で、TSV の大きさと sha256 のとおりに 7-Zip で取り出せる', bins.map((b) => [b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Massive XL.vst3', true, 92751856, MASSIVE_SHA],
  ]);
}

process.exitCode = failed ? 1 : 0;
