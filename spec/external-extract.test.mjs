#!/usr/bin/env node
// spec/external-extract.test.mjs : tools/external-inputs の取り出しのツール(crc32・lzma2・pluginName・inno・pe・照合・7-Zip の項目)を確かめる。
// 実物が在るときは、それとも照らす: lift/out-app/external の Vital のインストーラ(Inno Setup 6.7.0)と、lift/out-app/external-extra の small の Sylenth1(zip)・
// MAIM(Inno Setup 6.4.0.1)・Valhalla Room(Inno Setup 5.5.7)・Fresh Air(zip)の VST3 の行と、massive-xl の Massive XL (InstallAware) および softube のブロック圧縮 NSIS 7 件。
// 実物は、そのグループのフォルダが復元されているときだけ確かめ、無いときは skip する(small だけの作業者は Massive XL を skip する)。
// GITHUB_ACTIONS が true のときは空振りの合格にしない: 対象グループが一つも無いときや、復元したフォルダに installer が無いときは失敗する。
// SublabXL は spec/external-inno-small.test.mjs で確かめる。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDir, lockEntry } from '../tools/external-inputs/check.mjs';
import { crc32, innoFiles, innoVersion, isInnoSetupFile } from '../tools/external-inputs/inno.mjs';
import { lzma2Decode } from '../tools/external-inputs/lzma2.mjs';
import { xxh32, xxh3_128, xxh3_128Hex } from '../tools/external-inputs/xxhash.mjs';
import { extraInstallers, extractExtra, extractInno, innoName, innoPlugins, inventoryRows, installerBinaries, lockKeyForName, matchPathRows, matchRows, namesItem, pluginName, vst3Rows } from '../tools/external-inputs/extract.mjs';
import { isPe, peImports } from '../tools/external-inputs/pe.mjs';
import { nsisBlockFiles } from '../tools/external-inputs/nsis.mjs';
import { sevenZipList, sevenZipRead } from '../tools/external-inputs/sevenzip.mjs';
import { spawnSync } from 'node:child_process';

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

const xxhFill = (len) => {
  const b = Buffer.alloc(len);
  let g = 2654435761n;
  for (let i = 0; i < len; i++) {
    b[i] = Number((g >> 56n) & 0xffn);
    g = (g * 11400714785074694797n) & ((1n << 64n) - 1n);
  }
  return b;
};
ok('xxh32 は xxHash v0.8.3 の公式テストベクタ(0・1・14・222)と一致する', [0, 1, 14, 222].map((n) => xxh32(xxhFill(n))), [0x02cc5d05, 0xcf65b03e, 0x1208e7e2, 0x5bd11dbd]);
ok('xxh3_128 は xxHash v0.8.3 の全サイズ分岐の公式テストベクタと一致する', [
  [0, 0x6001c324468d497fn, 0x99aa06d3014798d8n],
  [1, 0xc44bdff4074eecdbn, 0xa6cd5e9392000f6an],
  [6, 0x3e7039bdda43cfc6n, 0x082afe0b8162d12an],
  [12, 0x061a192713f69ad9n, 0x6e3efd8fc7802b18n],
  [24, 0x1e7044d28b1b901dn, 0x0ce966e4678d3761n],
  [48, 0xf942219aed80f67bn, 0xa002ac4e5478227en],
  [81, 0x5e8bafb9f95fb803n, 0x4952f58181ab0042n],
  [222, 0xf1aebd597cec6b3an, 0x337e09641b948717n],
  [403, 0xcdeb804d65c6dea4n, 0x1b6de21e332dd73dn],
  [512, 0x617e49599013cb6bn, 0x18d2d110dcc9bca1n],
  [2048, 0xdd59e2c3a5f038e0n, 0xf736557fd47073a5n],
].every(([n, lo, hi]) => {
  const got = xxh3_128(xxhFill(n));
  return got.lo === lo && got.hi === hi;
}), true);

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
const synthRow = (over) => ({ plugin: 'SublabXL', path: 'code$GetVST3_64Dir/SubLabXL.vst3', bytes: synthData.length, sha256: sha256(synthData), ...over });
ok('innoName は Inno の宛先を inputs/external-plugins.tsv の綴りにする(定数と内部名)', [
  innoName('{code:GetDir|VST3x64}\\ValhallaRoom.vst3'), innoName('{commoncf64}\\VST3\\Maim.vst3\\Contents\\x86_64-win\\Maim.vst3'),
], ['code$GetDir$VST3x64/ValhallaRoom.vst3', 'commoncf64/VST3/Maim.vst3/Contents/x86_64-win/Maim.vst3']);
ok('matchRows は行どおりの file なら、その binary を返す', matchRows([synthRow({})], synthFiles).map((b) => [b.base, b.sha256]), [['SubLabXL.vst3', sha256(synthData)]]);
ok('matchRows は sha256 が違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ sha256: '0'.repeat(64) })], synthFiles)), true);
ok('matchRows は大きさが違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ bytes: synthData.length + 1 })], synthFiles)), true);
ok('matchRows は行の file が installer に無ければ例外', threw(() => matchRows([synthRow({ path: 'code$GetVST3_64Dir/Other.vst3' })], synthFiles)), true);
const alternate = Buffer.from(synthData).fill(0, 0, 1);
const sameDest = { dest: synthFiles[0].dest, data: alternate };
ok('matchRows は同じ宛先の別ビルドを SHA-256 で区別する',
  matchRows([synthRow({}), synthRow({ sha256: sha256(alternate) })], [sameDest, ...synthFiles]).map((b) => b.sha256),
  [sha256(synthData), sha256(alternate)]);
ok('matchRows は同じ宛先・同じハッシュの複数エントリを拒否する',
  threw(() => matchRows([synthRow({})], [...synthFiles, ...synthFiles])), true);
ok('matchRows は異なる宛先の曖昧な一致をハッシュだけでは解決しない',
  threw(() => matchRows([synthRow({})], [...synthFiles, { ...sameDest, dest: `Top\\${sameDest.dest}` }])), true);

const vendorData = Buffer.from('synthetic vendor-placed bytes');
const vendorRow = { plugin: 'Synth', path: 'C__Program Files__Common Files__<提供元>__Synth/Synth.vst3', bytes: vendorData.length, sha256: sha256(vendorData) };
const vendorItem = (vendor) => `Top/C__Program Files__Common Files__${vendor}__Synth/Synth.vst3`;
const vendorRead = () => vendorData;
ok('伏せ字 <提供元> は 1 セグメントの任意文字列として、項目の末尾に当たる(最上位フォルダは外す)', matchPathRows([vendorRow], [vendorItem('VendorA')], vendorRead).map((b) => [b.base, b.sha256]), [['Synth.vst3', sha256(vendorData)]]);
ok('伏せ字に当たる項目が 0 件なら例外（何も取り出さない）', threw(() => matchPathRows([vendorRow], ['Top/other.vst3'], vendorRead)), true);
ok('伏せ字に当たる項目が 2 件なら例外（何も取り出さない）', threw(() => matchPathRows([vendorRow], [vendorItem('VendorA'), vendorItem('VendorB')], vendorRead)), true);
ok('伏せ字は 1 セグメント: / をまたぐ項目には当たらない', threw(() => matchPathRows([vendorRow], ['Top/C__Program Files__Common Files__VST3/VendorA__Synth/Synth.vst3'], vendorRead)), true);
ok('namesItem は行の先頭フォルダ(Fresh Air.Win/)が項目に無くても、末尾の段が揃えば当たる', namesItem('Fresh Air.Win/Fresh Air/C__Program Files_Common Files_VST3/<提供元>/Fresh Air.vst3', 'Fresh Air/C__Program Files_Common Files_VST3/VendorB/Fresh Air.vst3'), true);
ok('namesItem は項目の先頭フォルダ(Sylenth1 v3.075/)を外して当たる', namesItem('C__Program Files__Common Files__<提供元>__Sylenth1/Sylenth1.vst3', 'Sylenth1 v3.075/C__Program Files__Common Files__VendorA__Sylenth1/Sylenth1.vst3'), true);
ok('namesItem は段が違う項目(Sylenth1 のローダーの置き場所)には当たらない', namesItem('C__Program Files__Common Files__<提供元>__Sylenth1/Sylenth1.vst3', 'Sylenth1 v3.075/C__Program Files__Common Files__VST3__VendorA/Sylenth1.vst3'), false);
ok('namesItem は先頭の段の差が 2 段以上の項目には当たらない(root フォルダは 1 段だけ)', [namesItem('Synth/Synth.vst3', 'Top/Synth/Synth.vst3'), namesItem('Synth/Synth.vst3', 'Top/Sub/Synth/Synth.vst3')], [true, false]);

const MASSIVE = 'Massive XL 2.0.1 Setup PC.exe';
const MASSIVE_VST3 = 'data/OFFLINE/A21B94E7/8BE99FC5/Massive XL.vst3';
const MASSIVE_SHA = '2dd57547fb73f49d432c685387a72ae5619e1155de534579244fbc34ebd71659';
const pluginText = fs.readFileSync(tsvFile, 'utf8');
const extraText = fs.readFileSync(path.join(ROOT, 'ci/external-extra.tsv'), 'utf8');
ok('extraInstallers は ci/external-extra.tsv の massive-xl を { group, slug, key, name } で返す', extraInstallers(extraText, 'massive-xl'), [
  { group: 'massive-xl', slug: 'massive-xl', key: `installers/${MASSIVE}`, name: MASSIVE },
]);
ok('extraInstallers は bundles の 4 件をフル key 付きで返す', extraInstallers(extraText, 'bundles').map((x) => [x.slug, x.key, x.name]), [
  ['fabfilter', 'installers/FabFilter Total Bundle_1797102848.exe', 'FabFilter Total Bundle_1797102848.exe'],
  ['kickstart-2', 'installers/Kickstart 2.0.6 Setup.exe', 'Kickstart 2.0.6 Setup.exe'],
  ['aom', 'installers/A.O.M. Total Bundle v1.18.10.exe', 'A.O.M. Total Bundle v1.18.10.exe'],
  ['u-he', 'installers/u-he All Effects 2019.3 CE.exe', 'u-he All Effects 2019.3 CE.exe'],
]);
ok('extraInstallers は softube のネストされた key と basename を保持して 7 件返す', extraInstallers(extraText, 'softube').map((x) => [x.group, x.slug, x.key, x.name]), [
  ['softube', 'softube-amproom-cabloader', 'installers/Softube/Softube AmpRoomCabLoader Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube AmpRoomCabLoader Installer (64-bit) 2.6.48 902b28b5.exe'],
  ['softube', 'softube-amplifiers', 'installers/Softube/Softube Amplifiers Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube Amplifiers Installer (64-bit) 2.6.48 902b28b5.exe'],
  ['softube', 'softube-flow-mixing-suite', 'installers/Softube/Softube Flow Mixing Suite Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube Flow Mixing Suite Installer (64-bit) 2.6.48 902b28b5.exe'],
  ['softube', 'softube-load-ir', 'installers/Softube/Softube LoadIR Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube LoadIR Installer (64-bit) 2.6.48 902b28b5.exe'],
  ['softube', 'softube-saturation-knob', 'installers/Softube/Softube Saturation Knob Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube Saturation Knob Installer (64-bit) 2.6.48 902b28b5.exe'],
  ['softube', 'softube-plugin-scanner', 'installers/Softube/Softube Softube Plug-in Scanner Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube Softube Plug-in Scanner Installer (64-bit) 2.6.48 902b28b5.exe'],
  ['softube', 'softube-volume-pan-utility', 'installers/Softube/Softube Volume Pan Utility Installer (64-bit) 2.6.48 902b28b5.exe', 'Softube Volume Pan Utility Installer (64-bit) 2.6.48 902b28b5.exe'],
]);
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

const CI = process.env.GITHUB_ACTIONS === 'true';
const EXTRA_DIR = path.join(ROOT, 'lift/out-app/external-extra');
const massiveDir = path.join(EXTRA_DIR, 'massive-xl');
const smallDir = path.join(EXTRA_DIR, 'small');
const softubeDir = path.join(EXTRA_DIR, 'softube');
const bundlesDir = path.join(EXTRA_DIR, 'bundles');
if (CI && ![massiveDir, smallDir, softubeDir, bundlesDir].some((dir) => fs.existsSync(dir))) {
  failed++;
  console.log('FAIL external-extra の検証対象（massive-xl・small・softube・bundles）が復元されていない（GITHUB_ACTIONS では空振りの合格にしない）');
}
/**
 * whether the installer `name` of the group folder `dir` is here to check. A group folder that is not restored is skipped (a small-only worker does not check
 * Massive XL). A restored folder must have its installers: in GITHUB_ACTIONS a missing one fails; elsewhere it is skipped.
 */
function checkable(dir, name, what) {
  if (fs.existsSync(path.join(dir, name))) return true;
  if (!fs.existsSync(dir)) console.log(`skip ${path.basename(dir)} が無いので、${what} を試さない（この作業は復元していない）`);
  else if (CI) {
    failed++;
    console.log(`FAIL ${name} が無い（${path.basename(dir)} は復元されている。GITHUB_ACTIONS では ${what} を空振りの合格にしない）`);
  } else console.log(`skip ${name} が無いので、${what} を試さない`);
  return false;
}

if (checkable(massiveDir, MASSIVE, 'Massive XL の取り出し')) {
  const massiveFile = path.join(massiveDir, MASSIVE);
  const lock = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
  ok('Massive XL のインストーラは ci/artifacts.lock の大きさと sha256 のとおり', checkDir([lockEntry(lock, `installers/${MASSIVE}`)], massiveDir).ok, true);
  const bins = matchPathRows(vst3Rows(pluginText, MASSIVE), sevenZipList(massiveFile).paths, (item) => sevenZipRead(massiveFile, item));
  ok('Massive XL の VST3 は PE で、TSV の大きさと sha256 のとおりに 7-Zip で取り出せる', bins.map((b) => [b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Massive XL.vst3', true, 92751856, MASSIVE_SHA],
  ]);
}
function lzmaBlock(data) {
  const result = spawnSync('xz', ['--format=lzma', '-c'], { input: data });
  if (result.status !== 0) throw new Error(`xz failed: ${result.stderr}`);
  const block = Buffer.concat([Buffer.alloc(3), result.stdout.subarray(0, 5), result.stdout.subarray(13)]);
  block.writeUIntLE(block.length - 3, 0, 3);
  return block;
}

function nsisRecord(data) {
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(data.length));
  return Buffer.concat([length, data]);
}

const nsisTmp = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-nsis-'));
try {
  const file = path.join(nsisTmp, 'sample.exe');
  const stub = Buffer.alloc(512);
  stub.write('MZ');
  const first = Buffer.alloc(36);
  first.writeUInt32LE(0x70);
  first.writeUInt32LE(0xdeadbeef, 4);
  first.write('NullsoftInst', 8);
  const dir = '\x03\u809f\\Example.vst3\\Contents\\x86_64-win';
  const name = 'Example.vst3';
  const auxiliary = '\x03\u809a\\Helper.dll';
  const strings = Buffer.from(`${dir}\0${name}\0${auxiliary}\0Other.dll\0`, 'utf16le');
  const entry = (...words) => {
    const b = Buffer.alloc(36);
    words.forEach((w, i) => b.writeUInt32LE(w, i * 4));
    return b;
  };
  const nonPe = nsisRecord(Buffer.concat([Buffer.from('MZ text'), Buffer.alloc(2 ** 21 - 23)]));
  const pe = Buffer.concat([synthPe('x.dll'), Buffer.from('overlay')]);
  const pe32 = synthPe('x.dll');
  pe32.writeUInt16LE(0x14c, 0x84);
  pe32.writeUInt16LE(0x10b, 0x98);
  const peRecord = nsisRecord(pe);
  const nameIndex = dir.length + 1;
  const auxIndex = nameIndex + name.length + 1;
  const entries = [entry(11, 0, 1), entry(20, 0, nameIndex, nonPe.length), entry(20, 0, nameIndex, nonPe.length),
    entry(20, 0, auxIndex, nonPe.length + peRecord.length), entry(20, 0, auxIndex + auxiliary.length + 1, 0)];
  const table = Buffer.alloc(68);
  const stringsOff = table.length + entries.length * 36;
  [table.length, entries.length, stringsOff, 0, stringsOff + strings.length].forEach((w, i) => table.writeUInt32LE(w, 20 + i * 4));
  const header = Buffer.concat([table, ...entries, strings]);
  const stream = Buffer.concat([nonPe, peRecord, nsisRecord(pe32)]);
  first.writeUInt32LE(header.length, 20);
  first.writeBigUInt64LE(BigInt(stream.length), 28);
  const payload = [lzmaBlock(nsisRecord(header)), lzmaBlock(stream.subarray(0, 2 ** 21)), lzmaBlock(stream.subarray(2 ** 21)), Buffer.alloc(11)];
  const fileBytes = (parts = payload) => {
    first.writeUInt32LE(first.length + parts.reduce((size, b) => size + b.length, 0), 24);
    return Buffer.concat([stub, first, ...parts]);
  };
  const good = fileBytes();
  fs.writeFileSync(file, good);
  const relative = 'Example.vst3/Contents/x86_64-win/Example.vst3';
  ok('NSIS: ブロック境界をまたぐ PE を実パスで読み、オーバーレイを保持し、同じ抽出命令を重複登録しない',
    nsisBlockFiles(file).map(({ path, data }) => [path, sha256(data)]), [[relative, sha256(pe)], ['Helper.dll', sha256(pe32)]]);
  const row = { plugin: 'Example', path: relative, bytes: pe.length, sha256: sha256(pe) };
  ok('NSIS: 通常の照合経路でパス・サイズ・SHA-256 が一致する PE を返す', installerBinaries(file, [row]).map((b) => b.sha256), [row.sha256]);
  ok('NSIS: パス不一致、末尾セグメントだけの照合、サイズ不一致、ハッシュ不一致を拒否する',
    [{ path: 'Missing.vst3' }, { path: 'Contents/x86_64-win/Example.vst3' }, { bytes: 1 }, { sha256: sha256(pe32) }]
      .every((change) => threw(() => installerBinaries(file, [{ ...row, ...change }]))), true);
  const corrupt = Buffer.from(good);
  corrupt.writeUIntLE(0xffffff, stub.length + first.length + payload[0].length, 3);
  fs.writeFileSync(file, corrupt);
  ok('NSIS: 圧縮長が宣言された領域を越えるブロックを拒否する', threw(() => nsisBlockFiles(file)), true);
  fs.writeFileSync(file, good.subarray(0, good.length - 4));
  ok('NSIS: 宣言長に届かないファイルを拒否する', threw(() => nsisBlockFiles(file)), true);
  fs.writeFileSync(file, fileBytes([payload[0], lzmaBlock(Buffer.alloc(10)), ...payload.slice(2)]));
  ok('NSIS: 展開長が不足する非末尾ブロックを拒否する', threw(() => nsisBlockFiles(file)), true);
  const badStream = Buffer.from(stream);
  badStream.writeBigUInt64LE(BigInt(badStream.length), nonPe.length);
  fs.writeFileSync(file, fileBytes([payload[0], lzmaBlock(badStream.subarray(0, 2 ** 21)), payload[2], payload[3]]));
  ok('NSIS: ストリーム外を指すデータレコードを拒否する', threw(() => nsisBlockFiles(file)), true);
  fs.writeFileSync(file, stub);
  ok('NSIS: 署名が無ければ他形式に委譲する', nsisBlockFiles(file), null);
} finally {
  fs.rmSync(nsisTmp, { recursive: true, force: true });
}

if (fs.existsSync(softubeDir)) {
  const lock = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
  const installers = extraInstallers(extraText, 'softube');
  ok('softube の 7 件のインストーラは ci/artifacts.lock の大きさと sha256 のとおりに復元されている', checkDir(installers.map((x) => lockEntry(lock, x.key)), softubeDir).ok, true);
  const rows = pluginText.split(/\r?\n/).slice(1).map((ln) => ln.split('\t'));
  const expected = [1, 4, 4, 1, 4, 0, 1];
  ok('softube: 各インストーラの対象 PE 件数（スキャナは対象外）', installers.map(({ name }) => rows.filter((r) => r[1] === name).length), expected);
  for (const { name, slug } of installers) {
    ok(`${slug}: メタ情報が lock-verified`, /^lock-verified: true\r?$/m.test(fs.readFileSync(path.join(softubeDir, `${slug}.meta.txt`), 'utf8')), true);
    const catalog = nsisBlockFiles(path.join(softubeDir, name));
    const want = rows.filter((r) => r[1] === name).map((r) => [r[3], r[2], Number(r[4]), r[9]]).sort();
    const got = catalog.flatMap(({ path, data }) => {
      const coff = data.readUInt32LE(0x3c) + 4;
      if (data.readUInt16LE(coff) !== 0x8664 || data.readUInt16LE(coff + 20) !== 0x20b) return [];
      const format = path.endsWith('.vst3') ? 'VST3(ローダー)' : path.endsWith('.dll') ? 'VST2' : path.endsWith('.ssx') ? '共有コア(SSX)' : null;
      return format ? [[path.replace(/Softube(?=[ /])/g, '<提供元>'), format, data.length, sha256(data)]] : [];
    }).sort();
    ok(`${slug}: 対象 PE 全件のパス・形式・サイズ・SHA-256 が TSV と一致`, got, want);
  }
  const out = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-softube-'));
  try {
    const args = [path.join(ROOT, 'tools/external-inputs/extract.mjs'), '--extra', 'softube', out];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    ok('softube: --extra はロックと全行の照合を通過する', [result.status, result.stderr], [0, '']);
    if (result.status === 0) {
      const extracted = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
      const inventory = rows.filter((r) => installers.some(({ name }) => name === r[1]));
      ok('softube: --extra が書いたファイルは VST3・VST2・SSX の全行の大きさと SHA-256 に一致する',
        [extracted.length, inventory.every(([plugin, , , relative, bytes, , , , , digest]) => {
          // the TSV masks the vendor name as <提供元>; the extracted file keeps the installer's own name
          const dest = path.join(out, plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), path.posix.basename(relative.replace(/<提供元>/g, 'Softube')));
          if (!fs.existsSync(dest)) return false;
          const data = fs.readFileSync(dest);
          return data.length === Number(bytes) && sha256(data) === digest;
        })], [15, true]);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

const SYLENTH = 'Sylenth1 v3.075.zip';
const MAIM = 'Maim-1.1.1-Windows.exe';
const VALHALLA = 'Setup Valhalla Room v2.0.5.exe';
const smallItem = (name) => path.join(smallDir, name);
const errorOf = (fn) => {
  try {
    fn();
    return '';
  } catch (e) {
    return e.message;
  }
};

if (fs.existsSync(bundlesDir)) {
  const lock = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
  for (const { key, name, slug } of extraInstallers(extraText, 'bundles')) {
    if (!checkable(bundlesDir, name, 'bundles の取り出し')) continue;
    const verified = checkDir([lockEntry(lock, key)], bundlesDir).ok;
    ok(`${slug}: インストーラはロックと一致する`, verified, true);
    if (!verified) continue;
    const file = path.join(bundlesDir, name);
    if (slug === 'u-he') {
      ok(`${slug}: 暗号化アーカイブはパスワードなしでは開かない（行の照合はこの変更では行わない）`, /a password is required/.test(errorOf(() => innoFiles(fs.readFileSync(file)))), true);
    } else {
      const rows = inventoryRows(pluginText, name);
      const count = { fabfilter: 68, 'kickstart-2': 2, aom: 68 }[slug];
      const bins = innoPlugins(fs.readFileSync(file), rows);
      ok(`${slug}: 登録した VST3・VST2 はすべて TSV のサイズ・SHA-256 と一致する PE`,
        [bins.length, bins.every((b) => isPe(b.data))], [count, true]);
    }
  }
  const bundleNames = ['FabFilter Total Bundle_1797102848.exe', 'Kickstart 2.0.6 Setup.exe', 'A.O.M. Total Bundle v1.18.10.exe', 'u-he All Effects 2019.3 CE.exe'];
  if (bundleNames.every((name) => checkable(bundlesDir, name, 'bundles の取り出し'))) {
    const verifiedRows = bundleNames.slice(0, 3).flatMap((name) => vst3Rows(pluginText, name));
    const tmpOut = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-bundles-'));
    const lines = [];
    const write = process.stdout.write;
    let rc;
    try {
      process.stdout.write = (s) => {
        lines.push(...String(s).split('\n').filter((ln) => ln !== ''));
        return true;
      };
      rc = extractExtra('bundles', path.join(tmpOut, 'out'));
    } finally {
      process.stdout.write = write;
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
    const written = lines.map((ln) => JSON.parse(ln));
    ok('bundles の取り出しは未照合の u-he（パスワードが要る）を飛ばし、終了コード 1 を返す', rc, 1);
    ok('bundles の取り出しは照合済みの 3 件の VST3 だけを書き出し、各 sha256 は TSV の行と一致する',
      [written.length, written.every((w) => verifiedRows.some((r) => r.sha256 === w.sha256))], [verifiedRows.length, true]);
  }
}
const notInstaller = path.join(ROOT, 'inputs/external-plugins.tsv');
ok('installerBinaries は Inno Setup の loader でも 7-Zip で開ける installer でもないファイルを拒否する', threw(() => installerBinaries(notInstaller, vst3Rows(pluginText, SYLENTH))), true);
/** a file with the offset table of an Inno Setup loader (version 1) whose setup data is named `id` */
function synthInno(id) {
  const b = Buffer.alloc(0x200);
  const at = 0x40;
  Buffer.from([0x72, 0x44, 0x6c, 0x50, 0x74, 0x53, 0xcd, 0xe6, 0xd7, 0x7b, 0x0b, 0x2a]).copy(b, at);
  b.writeUInt32LE(1, at + 12);
  b.writeUInt32LE(0x100, at + 32);
  b.writeUInt32LE(0x180, at + 36);
  b.writeUInt32LE(crc32(b.subarray(at, at + 40)), at + 40);
  b.write(`${id}\0`, 0x100, 'latin1');
  return b;
}

// One unsolid, stored entry. The metadata blocks have independent CRC-32 checks.
function synthLegacyInno(encrypted) {
  const version = encrypted ? '5.5.7' : '6.0.0';
  const payload = Buffer.from('fixture bytes!');
  const dest = Buffer.from('{app}\\Fixture.vst3', 'utf16le');
  const salt = Buffer.from('12345678');
  const wrap = (raw) => {
    const head = Buffer.alloc(13);
    head.writeUInt32LE(4 + raw.length, 4);
    head.writeUInt32LE(crc32(head.subarray(4, 9)), 0);
    head.writeUInt32LE(crc32(raw), 9);
    return Buffer.concat([head, raw]);
  };
  const counts = Buffer.alloc(64);
  counts.writeInt32LE(1, 28);
  counts.writeInt32LE(1, 32);
  const header = Buffer.alloc(encrypted ? 93 : 103);
  if (encrypted) {
    const verifier = crypto.createHash('sha1').update('PasswordCheckHash').update(salt).update('pass', 'utf16le').digest();
    verifier.copy(header, 29);
    salt.copy(header, 49);
    header[91] = 0x20;
  } else {
    header[84] = 3; // LZMA1 globally, but the file location is flagged as stored.
  }
  const destSize = Buffer.alloc(4);
  destSize.writeUInt32LE(dest.length);
  const entries = wrap(Buffer.concat([Buffer.alloc((encrypted ? 32 : 34) * 4), counts, header,
    Buffer.alloc(4), destSize, dest, Buffer.alloc(8 * 4 + 43)]));
  const loc = Buffer.alloc(74);
  loc.writeBigInt64LE(BigInt(payload.length), 20);
  loc.writeBigInt64LE(BigInt(payload.length), 28);
  crypto.createHash('sha1').update(payload).digest().copy(loc, 36);
  if (encrypted) loc[72] = 0x40;
  // Known ciphertext generated with an independent RC4 implementation (1000-byte discard).
  const body = encrypted ? Buffer.concat([salt, Buffer.from('550fce7f942d27703fe73b2438cd', 'hex')]) : payload;
  const stub = synthInno(`Inno Setup Setup Data (${version}) (u)`);
  const sliceAt = 0x140 + entries.length + wrap(loc).length;
  stub.writeUInt32LE(sliceAt, 0x40 + 36);
  stub.writeUInt32LE(crc32(stub.subarray(0x40, 0x40 + 40)), 0x40 + 40);
  return Buffer.concat([stub.subarray(0, 0x140), entries, wrap(loc), Buffer.from('zlb\x1a', 'latin1'), body]);
}

const inno600 = synthLegacyInno(false);
ok('Inno 6.0.0 のヘッダーとオフセットテーブルからファイルを非実行で展開する',
  [innoVersion(inno600), ...innoFiles(inno600).map(({ dest, data }) => [dest, data.toString()])],
  ['6.0.0', ['{app}\\Fixture.vst3', 'fixture bytes!']]);
const encrypted557 = synthLegacyInno(true);
const openLegacy = (buf, password) => innoFiles(buf, undefined, { password });
ok('Inno 5.5.7 の暗号化チャンクはパスワードとファイルの SHA-1 を検証して展開する',
  openLegacy(encrypted557, 'pass').map(({ data }) => data.toString()), ['fixture bytes!']);
ok('Inno 5.5.7 はパスワードなしと誤ったパスワードを拒否する',
  [errorOf(() => innoFiles(encrypted557)), errorOf(() => openLegacy(encrypted557, 'wrong'))],
  ['Inno: a password is required', 'Inno: incorrect password']);
const corrupt557 = Buffer.from(encrypted557);
corrupt557[corrupt557.length - 1] ^= 1;
ok('Inno 5.5.7 は正しいパスワードでも改変されたチャンクを拒否する',
  /fails its SHA1/.test(errorOf(() => openLegacy(corrupt557, 'pass'))), true);

const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-'));
try {
  const unknownFile = path.join(tmpDir, 'unknown.exe');
  fs.writeFileSync(unknownFile, synthInno('Inno Setup Setup Data (6.4.0.2)'));
  ok('isInnoSetupFile は offset table の ID を持つファイルを Inno Setup と見て、TSV は見ない', [isInnoSetupFile(unknownFile), isInnoSetupFile(notInstaller)], [true, false]);
  const reason = errorOf(() => installerBinaries(unknownFile, vst3Rows(pluginText, SYLENTH)));
  ok('installerBinaries は知らない版(6.4.0.2)の Inno Setup を 7-Zip に回さず、版の例外で拒否する', /not a supported version/.test(reason), true);

  /** builds a synthetic Inno Setup 6.4.2-xxhash installer containing one stored PE file */
  const synthInno642Xxh = (destName, payload) => {
    const strBuf = (s, enc) => {
      const d = Buffer.from(s, enc);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(d.length, 0);
      return Buffer.concat([len, d]);
    };
    const wrapBlock = (raw) => {
      const chunks = [];
      for (let i = 0; i < raw.length; i += 4096) {
        const piece = raw.subarray(i, Math.min(i + 4096, raw.length));
        const c = Buffer.alloc(4);
        c.writeUInt32LE(xxh32(piece), 0);
        chunks.push(c, piece);
      }
      const body = Buffer.concat(chunks);
      const head = Buffer.alloc(5);
      head.writeUInt32LE(body.length, 0);
      head[4] = 0;
      const hcrc = Buffer.alloc(4);
      hcrc.writeUInt32LE(xxh32(head), 0);
      return Buffer.concat([hcrc, head, body]);
    };
    const b1Parts = [];
    for (let i = 0; i < 33; i++) b1Parts.push(strBuf('', 'utf16le'));
    for (let i = 0; i < 4; i++) b1Parts.push(strBuf('', 'latin1'));
    const counts = Buffer.alloc(64);
    counts.writeInt32LE(1, 7 * 4);
    counts.writeInt32LE(1, 8 * 4);
    b1Parts.push(counts);
    const fixed = Buffer.alloc(161);
    fixed[144] = 5;
    b1Parts.push(fixed);
    b1Parts.push(strBuf('src', 'utf16le'), strBuf(destName, 'utf16le'));
    for (let i = 2; i < 10; i++) b1Parts.push(strBuf('', 'utf16le'));
    const feTail = Buffer.alloc(43);
    feTail.writeInt32LE(0, 20);
    b1Parts.push(feTail);
    const b1 = wrapBlock(Buffer.concat(b1Parts));

    const loc = Buffer.alloc(71);
    loc.writeBigInt64LE(BigInt(payload.length), 20);
    loc.writeBigInt64LE(BigInt(payload.length), 28);
    Buffer.from(xxh3_128Hex(payload), 'hex').copy(loc, 36);
    const b2 = wrapBlock(loc);

    const slice = Buffer.concat([Buffer.from('zlb\x1a', 'latin1'), payload]);
    const setupId = Buffer.alloc(64);
    setupId.write('Inno Setup Setup Data (6.4.2)', 0, 'latin1');
    const offset1 = 0x80;
    const offset0 = offset1 + slice.length;
    const tbl = Buffer.alloc(56);
    Buffer.from([0x72, 0x44, 0x6c, 0x50, 0x74, 0x53, 0xcd, 0xe6, 0xd7, 0x7b, 0x0b, 0x2a]).copy(tbl, 0);
    tbl.writeUInt32LE(1, 12);
    tbl.writeBigInt64LE(BigInt(offset0), 36);
    tbl.writeBigInt64LE(BigInt(offset1), 44);
    tbl.writeUInt32LE(xxh32(tbl.subarray(0, 52)), 52);
    return Buffer.concat([Buffer.alloc(0x40), tbl, Buffer.alloc(offset1 - 0x40 - tbl.length), slice, setupId, b1, b2]);
  };
  const pePayload = synthPe('KERNEL32.dll');
  const xxhBuf = synthInno642Xxh('{cf}\\VST3\\Demo\\Demo Synth.vst3', pePayload);
  ok('innoVersion は 6.4.2-xxhash のオフセット表と ID を 6.4.2-xxhash と判定する', innoVersion(xxhBuf), '6.4.2-xxhash');
  ok('innoVersion は標準 6.4.2 のオフセット表と ID を 6.4.2 と判定する', innoVersion(synthInno('Inno Setup Setup Data (6.4.2)')), '6.4.2');
  const xxhFiles = innoFiles(xxhBuf);
  ok('innoFiles は 6.4.2-xxhash の PE を XXH32・XXH3-128 照合を通して返す', xxhFiles.map((f) => [f.dest, sha256(f.data)]), [
    ['{cf}\\VST3\\Demo\\Demo Synth.vst3', sha256(pePayload)],
  ]);
  const xxhExe = path.join(tmpDir, 'demo-642-xxh.exe');
  const xxhOut = path.join(tmpDir, 'out');
  fs.writeFileSync(xxhExe, xxhBuf);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'tools/external-inputs/extract.mjs'), '--file', xxhExe, xxhOut], { encoding: 'utf8' });
  const extractedFile = path.join(xxhOut, 'demo-synth', 'Demo Synth.vst3');
  ok('extract.mjs --file は未登録の単体 Inno Setup 6.4.2-xxhash から VST3 PE を抽出する', [
    cli.status,
    fs.existsSync(extractedFile),
    fs.existsSync(extractedFile) ? sha256(fs.readFileSync(extractedFile)) : '',
    JSON.parse(cli.stdout.trim()).plugin,
  ], [0, true, sha256(pePayload), 'Demo Synth']);

  // Nested R2 key (installers/Softube/... (64-bit) ...) in lockKeyForName, extractExtra, and extractInno
  const nestedName = 'Softube Saturation Knob Installer (64-bit) 2.6.48 902b28b5.exe';
  const nestedKey = `installers/Softube/${nestedName}`;
  const nestedBuf = synthInno642Xxh('{cf}\\VST3\\Saturation Knob.vst3', pePayload);
  const nestedDir = path.join(tmpDir, 'ext-extra', 'softube');
  fs.mkdirSync(nestedDir, { recursive: true });
  const nestedExe = path.join(nestedDir, nestedName);
  fs.writeFileSync(nestedExe, nestedBuf);
  const nestedLockPath = path.join(tmpDir, 'nested.lock');
  const nestedLockText = `# nested test lock\n${nestedKey}\t${nestedBuf.length}\t${sha256(nestedBuf)}\tabcd1234\tSoftube Saturation Knob 2.6.48\n`;
  fs.writeFileSync(nestedLockPath, nestedLockText);
  const dupLockPath = path.join(tmpDir, 'dup.lock');
  fs.writeFileSync(dupLockPath, `${nestedLockText}installers/Other/${nestedName}\t${nestedBuf.length}\t${sha256(nestedBuf)}\tabcd1234\tDup\n`);
  const nestedExtraTsv = path.join(tmpDir, 'nested-extra.tsv');
  fs.writeFileSync(nestedExtraTsv, `# nested extra\nsoftube-saturation-knob\tsoftube\t${nestedKey}\t${nestedBuf.length}\tSoftube Saturation Knob 2.6.48\n`);
  const nestedPluginTsv = path.join(tmpDir, 'nested-plugins.tsv');
  fs.writeFileSync(
    nestedPluginTsv,
    [
      'plugin\tinstaller\tformat\tpath\tbytes\tarch\timports\truntime\tnotes\tsha256',
      `Saturation Knob\t${nestedName}\tVST3\tcf/VST3/Saturation Knob.vst3\t${pePayload.length}\tx64\tkernel32.dll\t-\t-\t${sha256(pePayload)}`,
    ].join('\n') + '\n',
  );
  ok('lockKeyForName はネストされた installers/Softube/... key を一意に解決する', lockKeyForName(nestedLockText, nestedName), nestedKey);
  ok('lockKeyForName は該当無しの basename を拒否する', threw(() => lockKeyForName(nestedLockText, 'Missing.exe')), true);
  ok('lockKeyForName は重複する basename を拒否する（fail-closed）', threw(() => lockKeyForName(fs.readFileSync(dupLockPath, 'utf8'), nestedName)), true);

  const nestedExtraOut = path.join(tmpDir, 'out-nested-extra');
  const extraRc = extractExtra('softube', nestedExtraOut, {
    extraTsvPath: nestedExtraTsv,
    extraDir: path.join(tmpDir, 'ext-extra'),
    lockPath: nestedLockPath,
    pluginTsvPath: nestedPluginTsv,
  });
  const nestedExtraBin = path.join(nestedExtraOut, 'saturation-knob', 'Saturation Knob.vst3');
  ok('extractExtra はネストされた installers/Softube/... (64-bit) key を lock と照合して抽出する', [
    extraRc,
    fs.existsSync(nestedExtraBin),
    fs.existsSync(nestedExtraBin) ? sha256(fs.readFileSync(nestedExtraBin)) : '',
  ], [0, true, sha256(pePayload)]);

  const nestedInnoOut = path.join(tmpDir, 'out-nested-inno');
  const innoRc = extractInno(nestedExe, nestedInnoOut, { lockPath: nestedLockPath, pluginTsvPath: nestedPluginTsv });
  const nestedInnoBin = path.join(nestedInnoOut, 'saturation-knob', 'Saturation Knob.vst3');
  ok('extractInno はネストされた installers/Softube/... (64-bit) key を lock から一意解決して抽出する', [
    innoRc,
    fs.existsSync(nestedInnoBin),
    fs.existsSync(nestedInnoBin) ? sha256(fs.readFileSync(nestedInnoBin)) : '',
  ], [0, true, sha256(pePayload)]);
  const emptyLockPath = path.join(tmpDir, 'empty.lock');
  fs.writeFileSync(emptyLockPath, '# empty lock\n');
  ok('extractInno は重複 basename の lock では例外で拒否する（fail-closed）', /2 件/.test(errorOf(() => extractInno(nestedExe, path.join(tmpDir, 'out-dup-inno'), { lockPath: dupLockPath, pluginTsvPath: nestedPluginTsv }))), true);
  ok('extractInno は未登録 basename の lock では例外で拒否する（fail-closed）', /0 件/.test(errorOf(() => extractInno(nestedExe, path.join(tmpDir, 'out-miss-inno'), { lockPath: emptyLockPath, pluginTsvPath: nestedPluginTsv }))), true);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
if (checkable(smallDir, SYLENTH, 'Sylenth1 の取り出し')) {
  const bins = installerBinaries(smallItem(SYLENTH), vst3Rows(pluginText, SYLENTH));
  ok('Sylenth1 の VST3 とそのローダーは、伏せ字の行が zip の 1 項目ずつに当たり、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Sylenth1 ローダー', 'Sylenth1.vst3', true, 6656, '51f327ac661c63d74df257fd096b950cc1f07d02a87591c905b8036b6eb1e2b4'],
    ['Sylenth1', 'Sylenth1.vst3', true, 9724008, '43df78fb10151572977fe944e8985667d2a911bb1ea3b47f908d02ecb8cda5fc'],
  ]);
}
const FRESH = 'Fresh Air.Win.zip';
if (checkable(smallDir, FRESH, 'Fresh Air の取り出し')) {
  const bins = installerBinaries(smallItem(FRESH), vst3Rows(pluginText, FRESH));
  ok('Fresh Air の VST3 は、行の先頭フォルダ(Fresh Air.Win)が zip に無くても項目に当たり、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Fresh Air', 'Fresh Air.vst3', true, 250368, '58b22db6b2cd32cfc08e11ebe1fbabd4246cae8cf30fe39c53ada5886ef5aaaf'],
  ]);
}
if (checkable(smallDir, MAIM, 'MAIM(Inno Setup 6.4.0.1)の取り出し')) {
  const bins = installerBinaries(smallItem(MAIM), vst3Rows(pluginText, MAIM));
  ok('MAIM(Inno Setup 6.4.0.1)の VST3 は、7-Zip で開けず Inno Setup として、行の内部名で 1 件に当たり、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['MAIM', 'Maim.vst3', true, 8948224, 'ccfdb841a4201e77528bbffad1f747d3cbe98f2c5def9e5c49b157d0e22f0592'],
  ]);
}
if (checkable(smallDir, VALHALLA, 'Valhalla Room(Inno Setup 5.5.7)の取り出し')) {
  const bins = installerBinaries(smallItem(VALHALLA), vst3Rows(pluginText, VALHALLA));
  ok('Valhalla Room(Inno Setup 5.5.7)の VST3 は、7-Zip で開けず Inno Setup として、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Valhalla Room', 'ValhallaRoom.vst3', true, 4051456, '2ff9c28dfc927c24535518a978ed85dbc4d0c37c432db69eb04b3190065a7c98'],
  ]);
}

process.exitCode = failed ? 1 : 0;
