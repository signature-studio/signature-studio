#!/usr/bin/env node
// spec/external-extract.test.mjs : tools/external-inputs の取り出しのツール(crc32・lzma2・pluginName・inno・pe・照合・7-Zip の項目・名前と引数の検証・取り出し先の作り直し)を、
// 合成データと、リポジトリに追跡された inputs/・ci/ の TSV だけで確かめる。復元した拡張グループの実物は、ss-build の取り出し段と同じ
// extract.mjs --extra で取り出して PE の import を照合する。GITHUB_ACTIONS では、必要または復元した拡張グループの全件が揃っていなければ失敗する。実物の詳細は
// spec/external-extract-restored.check.mjs と spec/external-inno-*.test.mjs が確かめる。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDir, externalEntries, lockEntry, safeKey, safeName, safePathArg } from '../tools/external-inputs/check.mjs';
import { crc32, innoFiles, innoVersion, isInnoSetupFile } from '../tools/external-inputs/inno.mjs';
import { lzma2Decode } from '../tools/external-inputs/lzma2.mjs';
import { xxh32, xxh3_128, xxh3_128Hex } from '../tools/external-inputs/xxhash.mjs';
import { checkImports, coreRows, extraInstallers, extractDir, extractExtra, extractInno, innoName, inventoryRows, installerBinaries, lockKeyForName, matchPathRows, matchRows, namesItem, pluginName, stageRefusal, vst3Rows } from '../tools/external-inputs/extract.mjs';
import { isPe, peImports } from '../tools/external-inputs/pe.mjs';
import { nsisBlockFiles } from '../tools/external-inputs/nsis.mjs';
import { execFileSync, spawnSync } from 'node:child_process';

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
const tsvText = fs.readFileSync(tsvFile, 'utf8');
const tsvHead = tsvText.split(/\r?\n/)[0].split('\t');
ok('inputs/external-plugins.tsv は見出しが sha256 で終わる 10 列', [tsvHead.length, tsvHead[9]], [10, 'sha256']);
const tsvHashes = tsvText.split(/\r?\n/).slice(1).filter((ln) => ln !== '').map((ln) => ln.split('\t')[9]);
ok('inputs/external-plugins.tsv の sha256 列は全行が 64 桁の 16 進', tsvHashes.every((h) => /^[0-9a-f]{64}$/.test(h)), true);
ok('inputs/external-plugins.tsv の SublabXL は VST3・VST2 の 2 行を、この順で持つ', inventoryRows(tsvText, SUBLAB).map((r) => [r.plugin, r.base, r.bytes, r.sha256]), [
  ['SublabXL', 'SubLabXL.vst3', 68775936, '9ca22d3e0ca3e7ef0c8289bb2df32e2de65a66b13e18f99e5815e3c8eeb32652'],
  ['SublabXL', 'SubLabXL.dll', 68637184, '3846b60083b7c0239da6bff1abd4a32ee7f19b397d7b4349ced122b000658dc8'],
]);

const synthData = synthPe('KERNEL32.dll');
const synthFiles = [{ dest: '{code:GetVST3_64Dir}\\SubLabXL.vst3', data: synthData }];
const synthRow = (over) => ({ plugin: 'SublabXL', path: 'code$GetVST3_64Dir/SubLabXL.vst3', bytes: synthData.length, sha256: sha256(synthData), imports: 'KERNEL32.dll', ...over });
ok('innoName は Inno の宛先を inputs/external-plugins.tsv の綴りにする(定数と内部名)', [
  innoName('{code:GetDir|VST3x64}\\ValhallaRoom.vst3'), innoName('{commoncf64}\\VST3\\Maim.vst3\\Contents\\x86_64-win\\Maim.vst3'),
], ['code$GetDir$VST3x64/ValhallaRoom.vst3', 'commoncf64/VST3/Maim.vst3/Contents/x86_64-win/Maim.vst3']);
ok('matchRows は行どおりの file なら、その binary を返す', matchRows([synthRow({})], synthFiles).map((b) => [b.base, b.sha256]), [['SubLabXL.vst3', sha256(synthData)]]);
ok('matchRows は sha256 が違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ sha256: '0'.repeat(64) })], synthFiles)), true);
ok('matchRows は大きさが違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ bytes: synthData.length + 1 })], synthFiles)), true);
ok('matchRows は行の file が installer に無ければ例外', threw(() => matchRows([synthRow({ path: 'code$GetVST3_64Dir/Other.vst3' })], synthFiles)), true);
ok('matchRows は PE の import が行の import 列と違えば例外（何も取り出さない）', threw(() => matchRows([synthRow({ imports: 'user32.dll' })], synthFiles)), true);
ok('matchRows は import 列が無い行を例外にする（fail closed）', threw(() => matchRows([synthRow({ imports: undefined })], synthFiles)), true);

const kernelPe = synthPe('KERNEL32.dll');
const noImportsPe = synthPe('x.dll');
noImportsPe.writeUInt32LE(0, 0x110);
const importRow = (imports) => ({ plugin: 'P', path: 'p.vst3', imports });
ok('checkImports は PE の import と行の import 列が同じ集合なら通す(大文字小文字・順序・重複は問わない)', [
  threw(() => checkImports(importRow('KERNEL32.dll'), kernelPe)),
  threw(() => checkImports(importRow('kernel32.dll;KERNEL32.dll'), kernelPe)),
], [false, false]);
ok('checkImports は import が違う・import 列が無い・PE でない・空の import 列で PE に import がある、のどれでも拒否する', [
  threw(() => checkImports(importRow('user32.dll'), kernelPe)),
  threw(() => checkImports(importRow('KERNEL32.dll;USER32.dll'), kernelPe)),
  threw(() => checkImports({ plugin: 'P', path: 'p.vst3' }, kernelPe)),
  threw(() => checkImports(importRow('KERNEL32.dll'), Buffer.from('not a PE'))),
  threw(() => checkImports(importRow(''), kernelPe)),
], [true, true, true, true, true]);
ok('checkImports は import 表の無い PE を、行の import 列が空なら通す', threw(() => checkImports(importRow(''), noImportsPe)), false);

const vendorData = synthPe('KERNEL32.dll');
const vendorRow = { plugin: 'Synth', path: 'C__Program Files__Common Files__<提供元>__Synth/Synth.vst3', bytes: vendorData.length, sha256: sha256(vendorData), imports: 'KERNEL32.dll' };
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

const EVIL_SHA = '0'.repeat(64);
const badKeys = ['../x.exe', 'installers/../x.exe', '/abs/x.exe', 'installers\\x.exe', 'installers/x:y.exe', 'installers//x.exe', 'installers/./x.exe', ''];
ok('safeKey は親参照・絶対パス・バックスラッシュ・コロン・空の段を含む key を拒否する', badKeys.map((k) => threw(() => safeKey(k))), badKeys.map(() => true));
ok('safeKey は installers/Softube/... のネストした key を通す', safeKey('installers/Softube/Softube LoadIR Installer (64-bit) 2.6.48 902b28b5.exe'), 'installers/Softube/Softube LoadIR Installer (64-bit) 2.6.48 902b28b5.exe');
const badNames = ['..', '.', '', 'a/b.exe', 'a\\b.exe', 'a:b.exe', 'a\u0000b.exe'];
ok('safeName は区切り文字・親参照・空・コロン・制御文字を含む名前を拒否する', badNames.map((n) => threw(() => safeName(n))), badNames.map(() => true));
ok('safePathArg は親参照を含むパスを拒否し、絶対パスと相対パスは通す', [
  ['../x', 'a/../b', 'a\\..\\b', '', 'a\u0000b'].map((p) => threw(() => safePathArg(p))),
  [safePathArg('/tmp/out'), safePathArg('lift/out-app/external')],
], [[true, true, true, true, true], ['/tmp/out', 'lift/out-app/external']]);
const lockRowFor = (key) => `${key}\t1\t${EVIL_SHA}\tetag\tEvil (VST3)\n`;
ok('externalEntries は key が親参照・絶対パスの行を basename で隠さず拒否し、安全な key の名前を返す', [
  threw(() => externalEntries(lockRowFor('../x.exe'), '../x.exe\n')),
  threw(() => externalEntries(lockRowFor('/abs/x.exe'), '/abs/x.exe\n')),
  externalEntries(lockRowFor('installers/x.exe'), 'installers/x.exe\n').map((e) => e.name),
], [true, true, ['x.exe']]);
ok('lockEntry は安全な key の名前を basename で返し、親参照・絶対パスの key と 5 列でない行を拒否する', [
  lockEntry(lockRowFor('installers/a.exe'), 'installers/a.exe').name,
  threw(() => lockEntry(lockRowFor('../x.exe'), '../x.exe')),
  threw(() => lockEntry('installers/a.exe\t1\tabc\n', 'installers/a.exe')),
], ['a.exe', true, true]);
ok('lockKeyForName は親参照・区切り文字を含む名前を拒否する', [threw(() => lockKeyForName(lockRowFor('installers/a.exe'), '..')), threw(() => lockKeyForName(lockRowFor('installers/a.exe'), 'x/a.exe'))], [true, true]);
const extraRow = (key, group = 'small') => `slug-x\t${group}\t${key}\t1\tdesc\n`;
ok('extraInstallers は key が親参照・絶対パス・バックスラッシュの行と、5 列でない行、親参照の group を拒否する', [
  threw(() => extraInstallers(extraRow('installers/../x.exe'), 'small')),
  threw(() => extraInstallers(extraRow('/x.exe'), 'small')),
  threw(() => extraInstallers(extraRow('installers\\x.exe'), 'small')),
  threw(() => extraInstallers('slug-x\tsmall\tinstallers/x.exe\t1\n', 'small')),
  threw(() => extraInstallers(extraRow('installers/x.exe'), '../small')),
], [true, true, true, true, true]);
ok('extraInstallers は安全な行を従来どおり返す', extraInstallers(extraRow('installers/Fresh Air.Win.zip'), 'small').map((x) => [x.key, x.name]), [['installers/Fresh Air.Win.zip', 'Fresh Air.Win.zip']]);
const planHeader = 'plugin\tinstaller\tformat\tpath\tbytes\tarch\timports\truntime\tnotes\tsha256';
const planRow = (rowPath, bytes = '1', sha = EVIL_SHA) => ['Evil', 'Evil.exe', 'VST3', rowPath, bytes, 'x64', '-', '-', '-', sha].join('\t');
ok('vst3Rows は親参照・絶対パス・整数でない大きさ・64 桁でない sha256・10 列でない行を含む TSV を拒否する', [
  threw(() => vst3Rows(`${planHeader}\n${planRow('../evil.vst3')}\n`, 'Evil.exe')),
  threw(() => vst3Rows(`${planHeader}\n${planRow('/evil.vst3')}\n`, 'Evil.exe')),
  threw(() => vst3Rows(`${planHeader}\n${planRow('a/b.vst3', 'x')}\n`, 'Evil.exe')),
  threw(() => vst3Rows(`${planHeader}\n${planRow('a/b.vst3', '1', 'abc')}\n`, 'Evil.exe')),
  threw(() => vst3Rows(`${planHeader}\nEvil\tEvil.exe\tVST3\ta/b.vst3\t1\n`, 'Evil.exe')),
], [true, true, true, true, true]);
ok('vst3Rows は安全な行を従来どおり返す', vst3Rows(`${planHeader}\n${planRow('C__Program Files/Evil.vst3')}\n`, 'Evil.exe').map((r) => [r.base, r.bytes]), [['Evil.vst3', 1]]);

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

const massiveData = synthPe('KERNEL32.dll');
const massiveRow = (over) => ({ plugin: 'Massive XL', path: MASSIVE_VST3, bytes: massiveData.length, sha256: sha256(massiveData), imports: 'KERNEL32.dll', ...over });
const massiveRead = () => massiveData;
ok('matchPathRows は行どおりの item なら、その binary を返す', matchPathRows([massiveRow({})], [MASSIVE_VST3], massiveRead).map((b) => [b.base, b.sha256]), [['Massive XL.vst3', sha256(massiveData)]]);
ok('matchPathRows は item が installer に無ければ例外', threw(() => matchPathRows([massiveRow({})], ['data/other.vst3'], massiveRead)), true);
ok('matchPathRows は sha256 が違えば例外（何も取り出さない）', threw(() => matchPathRows([massiveRow({ sha256: '0'.repeat(64) })], [MASSIVE_VST3], massiveRead)), true);
ok('matchPathRows は大きさが違えば例外（何も取り出さない）', threw(() => matchPathRows([massiveRow({ bytes: massiveData.length + 1 })], [MASSIVE_VST3], massiveRead)), true);
ok('matchPathRows は PE の import が行の import 列と違えば例外（何も取り出さない）', threw(() => matchPathRows([massiveRow({ imports: 'user32.dll' })], [MASSIVE_VST3], massiveRead)), true);
ok('matchPathRows は basename が ".." になる項目を、大きさ・sha256・import が合っても、名前の検査で拒否する', (() => {
  try {
    matchPathRows([massiveRow({ path: 'x/..' })], ['x/..'], massiveRead);
    return 'no error';
  } catch (e) {
    return e.message;
  }
})(), '外部入力の名前が安全でない: ".."');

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
  const row = { plugin: 'Example', path: relative, bytes: pe.length, sha256: sha256(pe), imports: 'x.dll' };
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

const SYLENTH = 'Sylenth1 v3.075.zip';
const errorOf = (fn) => {
  try {
    fn();
    return '';
  } catch (e) {
    return e.message;
  }
};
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

  const dirIn = path.join(tmpDir, 'dir-in');
  fs.mkdirSync(dirIn, { recursive: true });
  const dirBuf = synthInno642Xxh('{cf}\\VST3\\Demo\\Demo Synth.vst3', pePayload);
  fs.writeFileSync(path.join(dirIn, 'Demo.exe'), dirBuf);
  const dirLock = path.join(tmpDir, 'dir.lock');
  fs.writeFileSync(dirLock, `installers/Demo.exe\t${dirBuf.length}\t${sha256(dirBuf)}\tabcd1234\tDemo Synth 1.0 (VST3)\n`);
  const dirList = path.join(tmpDir, 'dir-list.txt');
  fs.writeFileSync(dirList, 'installers/Demo.exe\n');
  const demoRow = (imports) => ['Demo Synth', 'Demo.exe', 'VST3', 'VST3/Demo/Demo Synth.vst3', pePayload.length, 'x64', imports, '-', '-', sha256(pePayload)].join('\t');
  const dirRun = (rows, out) => {
    const tsvPath = path.join(tmpDir, `dir-plugins-${path.basename(out)}.tsv`);
    fs.writeFileSync(tsvPath, [planHeader, ...rows].join('\n') + '\n');
    return extractDir(dirIn, out, { lockPath: dirLock, listPath: dirList, pluginTsvPath: tsvPath });
  };
  const dirOk = path.join(tmpDir, 'dir-out-ok');
  ok('extractDir は PE の import が行の import 列と一致する binary を、照合のあとで書く', [
    dirRun([demoRow('KERNEL32.dll')], dirOk),
    fs.existsSync(path.join(dirOk, 'demo-synth', 'Demo Synth.vst3')),
  ], [0, true]);
  const dirBad = path.join(tmpDir, 'dir-out-bad');
  ok('extractDir は PE の import が行の import 列と違えば例外にし、何も書かず、取り出し先も作らない', [
    /import が/.test(errorOf(() => dirRun([demoRow('user32.dll')], dirBad))),
    fs.existsSync(dirBad),
  ], [true, false]);
  const dirNoRow = path.join(tmpDir, 'dir-out-norow');
  ok('extractDir は VST3 の行が無い binary を例外にし、何も書かず、取り出し先も作らない', [
    /0 件/.test(errorOf(() => dirRun([], dirNoRow))),
    fs.existsSync(dirNoRow),
  ], [true, false]);

  const stale = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'stale.txt'), 'left by an earlier run');
  };
  const staleInno = path.join(tmpDir, 'out-stale-inno');
  stale(path.join(staleInno, 'saturation-knob'));
  stale(path.join(staleInno, 'other-run'));
  const staleInnoRc = extractInno(nestedExe, staleInno, { lockPath: nestedLockPath, pluginTsvPath: nestedPluginTsv });
  ok('extractInno は取り出し先の、今回の実行が書くプラグインのフォルダを作り直す: 前の残りは消え、今回の binary だけが残る（他の実行のフォルダは残す）', [
    staleInnoRc,
    fs.existsSync(path.join(staleInno, 'saturation-knob', 'stale.txt')),
    fs.existsSync(path.join(staleInno, 'saturation-knob', 'Saturation Knob.vst3')),
    fs.existsSync(path.join(staleInno, 'other-run', 'stale.txt')),
  ], [0, false, true, true]);
  const staleExtra = path.join(tmpDir, 'out-stale-extra');
  stale(path.join(staleExtra, 'saturation-knob'));
  const staleExtraRc = extractExtra('softube', staleExtra, { extraTsvPath: nestedExtraTsv, extraDir: path.join(tmpDir, 'ext-extra'), lockPath: nestedLockPath, pluginTsvPath: nestedPluginTsv });
  ok('extractExtra も、今回の実行が書くプラグインのフォルダを作り直す', [
    staleExtraRc,
    fs.existsSync(path.join(staleExtra, 'saturation-knob', 'stale.txt')),
    fs.existsSync(path.join(staleExtra, 'saturation-knob', 'Saturation Knob.vst3')),
  ], [0, false, true]);
  const headerOnlyTsv = path.join(tmpDir, 'header-only-plugins.tsv');
  fs.writeFileSync(headerOnlyTsv, `${tsvText.split(/\r?\n/)[0]}\n`);
  const noRowsOut = path.join(tmpDir, 'out-norows-extra');
  const noRowsRc = extractExtra('softube', noRowsOut, { extraTsvPath: nestedExtraTsv, extraDir: path.join(tmpDir, 'ext-extra'), lockPath: nestedLockPath, pluginTsvPath: headerOnlyTsv });
  ok('extractExtra は inputs/external-plugins.tsv に行の無いグループを 0 で終え、何も取り出さない（Issue #2240）', [noRowsRc, fs.existsSync(noRowsOut)], [0, false]);
  ok('extractInno は入力を含む取り出し先を拒否し、入力を消さない', [
    threw(() => extractInno(nestedExe, path.join(tmpDir, 'ext-extra'), { lockPath: nestedLockPath, pluginTsvPath: nestedPluginTsv })),
    fs.existsSync(nestedExe),
  ], [true, true]);
  ok('extractExtra は入力のフォルダを含む取り出し先を拒否し、入力を消さない', [
    threw(() => extractExtra('softube', path.join(tmpDir, 'ext-extra'), { extraTsvPath: nestedExtraTsv, extraDir: path.join(tmpDir, 'ext-extra'), lockPath: nestedLockPath, pluginTsvPath: nestedPluginTsv })),
    fs.existsSync(nestedExe),
  ], [true, true]);
  ok('extractExtra は親参照を含むグループ名を、フォルダを開く前に拒否する', threw(() => extractExtra('../softube', path.join(tmpDir, 'out-bad-group'), { extraTsvPath: nestedExtraTsv, extraDir: path.join(tmpDir, 'ext-extra'), lockPath: nestedLockPath, pluginTsvPath: nestedPluginTsv })), true);

  const outside = path.join(path.dirname(ROOT), 'stage-outside-repo');
  const refused = [
    [ROOT, []], [path.dirname(ROOT), []], [path.parse(ROOT).root, []], [path.join(ROOT, 'lift'), []], [path.join(ROOT, 'lift/out-app'), []],
    [path.join(ROOT, 'app'), []], [path.join(ROOT, 'lift/out-app/external-extra/small'), []], [path.join(ROOT, 'lift/out-app/external'), []],
    [path.join(ROOT, '.tmp-stage'), [path.join(ROOT, '.tmp-stage', 'in.exe')]], [path.join(ROOT, '.tmp-stage', 'in'), [path.join(ROOT, '.tmp-stage')]],
  ];
  ok('stageRefusal は、リポジトリとその親・根・製品のフォルダ・復元したフォルダ・入力と重なる取り出し先を拒否する（何も消さない）',
    refused.map(([p, inputs]) => stageRefusal(p, inputs) !== null), refused.map(() => true));
  ok('stageRefusal は、.tmp-* の下・lift/out-app/ の下・リポジトリの外の取り出し先を通す', [
    stageRefusal(path.join(ROOT, '.tmp-stage'), []), stageRefusal(path.join(ROOT, 'lift/out-app/stage'), []), stageRefusal(outside, []),
  ], [null, null, null]);
  const extractCli = path.join(ROOT, 'tools/external-inputs/extract.mjs');
  const checkCli = path.join(ROOT, 'tools/external-inputs/check.mjs');
  const runCli = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const parentOut = `${tmpDir}${path.sep}..${path.sep}cli-escape`;
  ok('extract.mjs は親参照・グループ名の区切り文字を含む CLI 引数を拒否し（終了コード 64）、何も作らない', [
    runCli(extractCli, ['--extra', '../small', path.join(tmpDir, 'cli-out')]).status,
    runCli(extractCli, ['--extra', 'small/x', path.join(tmpDir, 'cli-out')]).status,
    runCli(extractCli, ['--file', nestedExe, parentOut]).status,
    runCli(extractCli, ['--inno', nestedExe, parentOut]).status,
    runCli(extractCli, [nestedDir, parentOut]).status,
    fs.existsSync(path.join(ROOT, 'cli-escape')) || fs.existsSync(path.join(tmpDir, 'cli-out')),
  ], [64, 64, 64, 64, 64, false]);
  const keepOut = path.join(tmpDir, 'cli-keep');
  stale(path.join(keepOut, 'old'));
  ok('extract.mjs DIR OUT は照合が通らないとき、取り出し先の既存内容に触らない', [
    runCli(extractCli, [nestedDir, keepOut]).status,
    fs.existsSync(path.join(keepOut, 'old', 'stale.txt')),
  ], [1, true]);
  const staleCli = path.join(tmpDir, 'cli-stale');
  stale(path.join(staleCli, 'demo-synth'));
  const cliStale = runCli(extractCli, ['--file', xxhExe, staleCli]);
  ok('extract.mjs --file は今回の実行が書くプラグインのフォルダを作り直す', [
    cliStale.status,
    fs.existsSync(path.join(staleCli, 'demo-synth', 'stale.txt')),
    fs.existsSync(path.join(staleCli, 'demo-synth', 'Demo Synth.vst3')),
  ], [0, false, true]);
  ok('check.mjs は親参照・余分な引数・--lock の値の欠落を拒否する（終了コード 64）', [
    runCli(checkCli, [`${nestedDir}${path.sep}..`]).status,
    runCli(checkCli, [nestedDir, '--lock', `${tmpDir}${path.sep}..${path.sep}x.lock`]).status,
    runCli(checkCli, [nestedDir, 'extra']).status,
    runCli(checkCli, [nestedDir, '--lock']).status,
  ], [64, 64, 64, 64]);

  const groupRoot = path.join(tmpDir, 'group-check');
  const groupDir = path.join(groupRoot, 'small');
  const groupTsv = `${extraRow('installers/a.exe')}${extraRow('installers/b.exe')}`;
  const lockA = `installers/a.exe\t${synthData.length}\t${sha256(synthData)}\tetag\tA\n`;
  const lockBoth = `${lockA}installers/b.exe\t${synthData.length}\t${sha256(synthData)}\tetag\tB\n`;
  const groupFailure = (lock) => errorOf(() => checkExtraGroup('small', groupRoot, groupTsv, lock));
  ok('復元の完全性: 必要だが未復元なら失敗する', groupFailure(lockBoth), 'A: missing, B: missing');
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(path.join(groupDir, 'a.exe'), synthData);
  ok('復元の完全性: グループの一部だけの復元では失敗する', groupFailure(lockBoth), 'B: missing');
  fs.writeFileSync(path.join(groupDir, 'b.exe'), synthData);
  ok('復元の完全性: 全ファイルがあっても lock の行が欠ければ失敗する', /lock に installers\/b\.exe が無い/.test(groupFailure(lockA)), true);
  ok('復元の完全性: 全ファイルが lock と一致すれば合格する', groupFailure(lockBoth), '');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Issue #2891: the kilohearts group also takes its shared core (共有コア HeartCore.core_64) from the nested archive, beside its VST3 row. The zip holds
// windows.zip/<hash> (a zip) that holds the module and the core, as the real installer does. A core that differs (size, sha256 or imports), or that is
// not in the archive, takes nothing (fail closed). Issue #3049: the same holds for every group (see the block after this one).
{
  const khs = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-khs-'));
  try {
    const modPe = synthPe('USER32.dll');
    const corePe = synthPe('KERNEL32.dll');
    const stage = path.join(khs, 'stage');
    fs.mkdirSync(path.join(stage, 'win'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'windows.zip'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'win', 'kHs Test.vst3_64'), modPe);
    fs.writeFileSync(path.join(stage, 'win', 'HeartCore.core_64'), corePe);
    execFileSync('7z', ['a', '-tzip', '-bd', '--', path.join(stage, 'windows.zip', 'a1b2c3'), 'kHs Test.vst3_64', 'HeartCore.core_64'], { cwd: path.join(stage, 'win'), stdio: ['ignore', 'pipe', 'pipe'] });
    const kiloZip = path.join(khs, 'Kilo Test.zip');
    execFileSync('7z', ['a', '-tzip', '-bd', '--', kiloZip, 'windows.zip'], { cwd: stage, stdio: ['ignore', 'pipe', 'pipe'] });
    const kilo = fs.readFileSync(kiloZip);
    const lockPath = path.join(khs, 'kilo.lock');
    fs.writeFileSync(lockPath, `# kilo test lock\ninstallers/Kilo Test.zip\t${kilo.length}\t${sha256(kilo)}\tetag\tKilo Test\n`);
    const extraTsv = path.join(khs, 'extra.tsv');
    fs.writeFileSync(extraTsv, `# kilo test\nkilo-test\tkilohearts\tinstallers/Kilo Test.zip\t${kilo.length}\tKilo Test\nkilo-small\tsmall\tinstallers/Kilo Test.zip\t${kilo.length}\tKilo Test\n`);
    for (const group of ['kilohearts', 'small']) {
      fs.mkdirSync(path.join(khs, 'ext', group), { recursive: true });
      fs.copyFileSync(kiloZip, path.join(khs, 'ext', group, 'Kilo Test.zip'));
    }
    const coreLine = ({ p = 'Kilo Test/windows/HeartCore.core_64', imports = 'KERNEL32.dll', size = corePe.length, sha = sha256(corePe) } = {}) =>
      `HeartCore\tKilo Test.zip\t共有コア(VST3 の shim が LoadLibrary で開く)\t${p}\t${size}\t0\t${imports}\t-\t-\t${sha}`;
    const pluginTsv = (core) => `名前\t提供元の zip\t形式\tPE の相対パス\t大きさ\tSizeOfImage\timport の DLL\tAVX 系の mnemonic の数\tlift の見込み\tsha256\n`
      + `Kilo Test\tKilo Test.zip\tVST3\tKilo Test/windows/kHs Test.vst3_64\t${modPe.length}\t0\tUSER32.dll\t-\t-\t${sha256(modPe)}\n${core}\n`;
    const extractWith = (group, core, out) => {
      const tsvPath = path.join(khs, 'plugins.tsv');
      fs.writeFileSync(tsvPath, pluginTsv(core));
      return extractExtra(group, out, { extraTsvPath: extraTsv, extraDir: path.join(khs, 'ext'), lockPath, pluginTsvPath: tsvPath });
    };
    ok('coreRows は 共有コア の行だけを返す', coreRows(pluginTsv(coreLine()), 'Kilo Test.zip').map((r) => r.plugin), ['HeartCore']);
    const good = path.join(khs, 'out-good');
    ok('kilohearts: 共有コアは VST3 の行と一緒に、入れ子の zip から取り出す（大きさ・sha256・import が表と一致）',
      [extractWith('kilohearts', coreLine(), good), fs.readFileSync(path.join(good, 'heartcore', 'HeartCore.core_64')).equals(corePe), fs.readFileSync(path.join(good, 'kilo-test', 'kHs Test.vst3_64')).equals(modPe)],
      [0, true, true]);
    const failures = [
      ['sha256 が表と違う', coreLine({ sha: '0'.repeat(64) })],
      ['大きさが表と違う', coreLine({ size: corePe.length + 1 })],
      ['import が表と違う', coreLine({ imports: 'USER32.dll' })],
      ['入れ子の zip に無い', coreLine({ p: 'Kilo Test/windows/Missing.core_64' })],
    ];
    for (const [i, [what, core]] of failures.entries()) {
      const out = path.join(khs, `out-bad-${i}`);
      ok(`kilohearts: 共有コアの${what}なら、VST3 も含め何も取り出さない(fail closed)`, [threw(() => extractWith('kilohearts', core, out)), fs.existsSync(out)], [true, false]);
    }
    const small = path.join(khs, 'out-small');
    ok('small: 共有コアも VST3 の行と一緒に、入れ子の zip から取り出す（グループ名に依存しない・Issue #3049）', [extractWith('small', coreLine(), small), fs.readdirSync(small).sort()], [0, ['heartcore', 'kilo-test']]);
  } finally {
    fs.rmSync(khs, { recursive: true, force: true });
  }
}

// Issue #3049: the shared cores (共有コア rows, and 共有コア DLL such as Massive XL's onnxruntime.dll) are taken with the VST3 rows of every group, not only
// kilohearts. This zip has no nested archive: the module, a .core_64 and a .dll core sit at its top. A core that differs (size, sha256 or imports), or that is
// not in the archive, takes nothing (fail closed).
{
  const dllc = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-core-'));
  try {
    const modPe = synthPe('USER32.dll');
    const core64Pe = synthPe('KERNEL32.dll');
    const dllPe = synthPe('ADVAPI32.dll');
    const stage = path.join(dllc, 'stage');
    fs.mkdirSync(path.join(stage, 'Demo Suite'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'Demo Suite', 'Demo.vst3'), modPe);
    fs.writeFileSync(path.join(stage, 'Demo Suite', 'Demo Core.core_64'), core64Pe);
    fs.writeFileSync(path.join(stage, 'Demo Suite', 'onnxruntime.dll'), dllPe);
    const zipPath = path.join(dllc, 'Demo Suite.zip');
    execFileSync('7z', ['a', '-tzip', '-bd', '--', zipPath, 'Demo Suite'], { cwd: stage, stdio: ['ignore', 'pipe', 'pipe'] });
    const zip = fs.readFileSync(zipPath);
    const lockPath = path.join(dllc, 'demo.lock');
    fs.writeFileSync(lockPath, `installers/Demo Suite.zip\t${zip.length}\t${sha256(zip)}\tetag\tDemo Suite\n`);
    const extraPath = path.join(dllc, 'extra.tsv');
    fs.writeFileSync(extraPath, `demo-suite\tdllgroup\tinstallers/Demo Suite.zip\t${zip.length}\tDemo Suite\n`);
    fs.mkdirSync(path.join(dllc, 'ext', 'dllgroup'), { recursive: true });
    fs.copyFileSync(zipPath, path.join(dllc, 'ext', 'dllgroup', 'Demo Suite.zip'));
    const rowOf = ({ plugin, format, p, pe, imports, sha = sha256(pe), bytes = pe.length }) =>
      [plugin, 'Demo Suite.zip', format, p, bytes, '0', imports, '-', '-', sha].join('\t');
    const coreLines = ({ core = {}, dll = {} } = {}) => [
      rowOf({ plugin: 'Demo', format: 'VST3', p: 'Demo Suite/Demo.vst3', pe: modPe, imports: 'USER32.dll' }),
      rowOf({ plugin: 'Demo Core', format: '共有コア(VST3 の shim が LoadLibrary で開く)', p: 'Demo Suite/Demo Core.core_64', pe: core64Pe, imports: 'KERNEL32.dll', ...core }),
      rowOf({ plugin: 'onnxruntime', format: '共有コア DLL', p: 'Demo Suite/onnxruntime.dll', pe: dllPe, imports: 'ADVAPI32.dll', ...dll }),
    ].join('\n');
    const tsvHead = '名前\t提供元の zip\t形式\tPE の相対パス\t大きさ\tSizeOfImage\timport の DLL\tAVX 系の mnemonic の数\tlift の見込み\tsha256\n';
    const extractWith = (body, out) => {
      const tsvPath = path.join(dllc, `plugins-${path.basename(out)}.tsv`);
      fs.writeFileSync(tsvPath, `${tsvHead}${body}\n`);
      return extractExtra('dllgroup', out, { extraTsvPath: extraPath, extraDir: path.join(dllc, 'ext'), lockPath, pluginTsvPath: tsvPath });
    };
    ok('coreRows は 共有コア と 共有コア DLL の行を、どちらも返す', coreRows(`${tsvHead}${coreLines()}\n`, 'Demo Suite.zip').map((r) => r.base), ['Demo Core.core_64', 'onnxruntime.dll']);
    const good = path.join(dllc, 'out-good');
    ok('非 kilohearts(dllgroup): 共有コア(.core_64)と 共有コア DLL(.dll)を VST3 の行と一緒に取り出す（大きさ・sha256・import が表と一致）', [
      extractWith(coreLines(), good),
      fs.readFileSync(path.join(good, 'demo', 'Demo.vst3')).equals(modPe),
      fs.readFileSync(path.join(good, 'demo-core', 'Demo Core.core_64')).equals(core64Pe),
      fs.readFileSync(path.join(good, 'onnxruntime', 'onnxruntime.dll')).equals(dllPe),
    ], [0, true, true, true]);
    const failures = [
      ['.core_64 の sha256 が表と違う', coreLines({ core: { sha: '0'.repeat(64) } })],
      ['.core_64 の大きさが表と違う', coreLines({ core: { bytes: core64Pe.length + 1 } })],
      ['.core_64 の import が表と違う', coreLines({ core: { imports: 'USER32.dll' } })],
      ['.core_64 が zip に無い', coreLines({ core: { p: 'Demo Suite/Missing.core_64' } })],
      ['.dll の sha256 が表と違う', coreLines({ dll: { sha: '0'.repeat(64) } })],
      ['.dll の大きさが表と違う', coreLines({ dll: { bytes: dllPe.length + 1 } })],
      ['.dll の import が表と違う', coreLines({ dll: { imports: 'USER32.dll' } })],
      ['.dll が zip に無い', coreLines({ dll: { p: 'Demo Suite/Missing.dll' } })],
    ];
    for (const [i, [what, body]] of failures.entries()) {
      const out = path.join(dllc, `out-bad-${i}`);
      ok(`非 kilohearts(dllgroup): 共有コアの${what}なら、VST3 も含め何も取り出さない(fail closed)`, [threw(() => extractWith(body, out)), fs.existsSync(out)], [true, false]);
    }
  } finally {
    fs.rmSync(dllc, { recursive: true, force: true });
  }
}

const inCi = process.env.GITHUB_ACTIONS === 'true';
const extraDir = path.join(ROOT, 'lift/out-app/external-extra');
const extraGroups = [...new Set(extraText.split(/\r\n|\r|\n/).filter((ln) => ln !== '' && !ln.startsWith('#')).map((ln) => ln.split('\t')[1]))];
const restoredGroups = extraGroups.filter((g) => fs.existsSync(path.join(extraDir, g)));
function checkExtraGroup(group, root, manifest, lock) {
  const entries = extraInstallers(manifest, group).map(({ key }) => lockEntry(lock, key));
  if (entries.length === 0) throw new Error('ci/external-extra.tsv に対象のインストーラーが無い');
  const checked = checkDir(entries, path.join(root, group));
  if (!checked.ok) throw new Error(checked.files.filter((file) => !file.ok).map(({ used, reason }) => `${used}: ${reason}`).join(', '));
}

// 名指し復元（L-123）に合わせ、復元済みまたは needed-groups.sh が必要と判定したグループだけを照合する。
// 対象グループは全件が lock と一致する必要がある。対象がなければ合格とする。
const ciTargets = (groups, need, restored) => groups.map((g) => [g, need.get(`need_${g.replace(/-/g, '_')}`) === 'true' || restored.includes(g) ? 'check' : 'skip']);
ok('対象選択: 必要なグループと復元したグループは確かめ、どちらでもないグループは飛ばす', ciTargets(['small', 'massive-xl', 'kilohearts'], new Map([['need_small', 'false'], ['need_massive_xl', 'true'], ['need_kilohearts', 'false']]), ['kilohearts']), [['small', 'skip'], ['massive-xl', 'check'], ['kilohearts', 'check']]);
ok('対象選択: 必要なのに復元が無いグループは対象に入る（その判定は FAIL になる）', ciTargets(['kilohearts'], new Map([['need_kilohearts', 'true']]), []), [['kilohearts', 'check']]);
ok('対象選択: 必要も復元も無いグループは飛ばし、対象が無ければ判定は合格（何も確かめない）', ciTargets(['small', 'bundles'], new Map(), []), [['small', 'skip'], ['bundles', 'skip']]);
if (inCi) {
  const needed = spawnSync('bash', [path.join(ROOT, '.github/actions/setup-external-extra/needed-groups.sh')], { cwd: ROOT, encoding: 'utf8' });
  if (needed.status !== 0) {
    ok('GITHUB_ACTIONS: needed-groups.sh の実行結果', [needed.status, needed.error?.message ?? needed.stderr], [0, '']);
  } else {
    ok('GITHUB_ACTIONS では needed-groups.sh が終了コード 0 で終わる', needed.status, 0);
    const need = new Map(needed.stdout.split('\n').filter((ln) => ln.includes('=')).map((ln) => ln.split('=')));
    const lockText = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
    for (const [group, action] of ciTargets(extraGroups, need, restoredGroups)) {
      if (action === 'skip') {
        console.log(`skip ${group} は復元していないので、この判定の対象から外す（製品に必要でもない）`);
        continue;
      }
      ok(`GITHUB_ACTIONS: ${group} は必要または復元済みで、全件が ci/artifacts.lock と照合でき揃っている`,
        errorOf(() => checkExtraGroup(group, extraDir, extraText, lockText)), '');
    }
  }
}
for (const group of restoredGroups) {
  const out = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-extra-'));
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/external-inputs/extract.mjs'), '--extra', group, out], { encoding: 'utf8' });
    // inputs/external-plugins.tsv に VST3 の行が無いグループ(bundles)は、取り出すものが無いと標準エラーに書いて 0 で終わり、何も書かない（Issue #2240）
    if (r.stderr === `${group}: inputs/external-plugins.tsv に VST3 の行が無いので、取り出すモジュールは無い\n`) {
      ok(`${group}: 行の無いグループは 0 で終え、何も取り出さない（Issue #2240）`, [r.status, fs.readdirSync(out)], [0, []]);
    } else {
      ok(`${group}: 復元した実物の PE の import は inputs/external-plugins.tsv の import 列と一致し、--extra が全行を取り出す`, [r.status, r.stderr], [0, '']);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

process.exitCode = failed ? 1 : 0;
