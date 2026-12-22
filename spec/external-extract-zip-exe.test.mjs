#!/usr/bin/env node
// spec/external-extract-zip-exe.test.mjs : pure-repo synthetic unit tests for L-133:
// - Inno Setup 6.0.0 (u) parsing & fail-closed validation
// - Nested archive unwrapping (max depth 2, the measured Kilohearts chain; fail-closed on multi-.exe, non-installer, PE-only .exe, and depth > 2)
// - ci/external-extra.tsv + ci/artifacts.lock (extraInstallers / lockKeyForName) for the 3 new Valhalla small-group entries
// - model-router.mjs detectExternalGroups() matching & Non-Goals exclusion for Valhalla Freq Echo, Space Modulator, Supermassive
// 実測記録（Issue #2908、7-Zip 26.00、復元済みの lift/out-app/external-extra/kilohearts/Kilohearts Offline Installer.zip を sevenZipList で段ごとに一覧し、HEAD で再確認）:
// - 段 0（外側 zip）: 2 件。`Kilohearts Installer.exe`（PE のみのローダー）と `payload.dat`（zip 形式）。
// - 段 0 の `Kilohearts Installer.exe`: 7-Zip の一覧は 215 件で、すべて PE 自身の節（.text .rdata .data .pdata .reloc _RDATA CERTIFICATE）と .rsrc/ 以下の資源。
//   アーカイブ項目は無く、isPeLoader は真になる（PE のみのローダーと判定する）。
// - 段 1（payload.dat）: 90 件（ディレクトリ項目を除く）。`X.zip/<hash>` が 89 件（すべて zip 形式と確認）と index.json 1 件。VST3 を含むのは
//   `windows.zip/1ccb1df8c8f10745` の 1 件だけで、残りの 88 件はプリセット・データ系の zip。holdsVst3 は 89 件を 1 件ずつ一時ファイルへ展開して判定する。
// - 段 2（windows.zip/1ccb1df8c8f10745）: 143 件。`*.vst3_64` 47 件、`*.vst2_64` 47 件、`*.aaxplugin` 47 件、`HeartCore.core_64` 1 件、
//   `product_index.json` 1 件。入れ子のアーカイブと .exe は無いので、深さ 2 の段は直接一致で取り出せる（refuseDeeper は拒否しない）。
// - inputs/external-plugins.tsv の Kilohearts Offline Installer.zip の VST3 行は 47 件（形式 VST3(VST2 と同じ PE)）。HEAD の `extract.mjs --extra kilohearts` は 24 秒・終了コード 0 で、
//   47 件を取り出し、各件の大きさ・sha256・import が表の行と一致した（47/47）。HeartCore.core_64 は「共有コア」の行で VST3 行ではない。
// - 段の判定規則: 兄弟項目が zip かは名前ではなく先頭 4 バイトの zip 署名で判定する（isZipSignature）。段 0 の `.exe` と並存する項目も同じ判定で、読めない項目は段ごと拒否する。
//   深さ 2 の段は、名前が .exe・.zip の項目か、zip 署名の項目が 1 件でもあれば拒否する（refuseDeeper）。
// - 基底（origin/main）の同じ実行は終了コード 1 で、`Carve EQ: extracted/Kilohearts Offline Installer/windows/Carve EQ.vst3_64 に当たる項目が 0 件ある` と止まる。
// 他グループの確認（実物が復元されているのは softube と kilohearts だけ。small と massive-xl の実物は未復元で、下の記録は構造の推定を含む）:
// - softube（7 件のインストーラ、15 件の抽出）: 基底（origin/main）と HEAD で `--extra softube` を実行し、JSON 行 15 件と出力ファイル 13 件が一致（cmp と diff -r で同一）。
//   softube の入力は NSIS の .exe 直置きで、zip の経路（nestedBinaries）には入らない。
// - small: 実物は未復元（lift/out-app/external-extra/small/ が無い）。spec/external-inno-small.test.mjs と spec/external-inno-legacy.test.mjs は実物が無いため HEAD でも失敗する。
//   zip の経路（Valhalla・Chroma）は下の合成テストで確かめる。
// - massive-xl: 実物は未復元。VST3 行は InstallAware のアーカイブ内の項目への直接一致で、入れ子の経路（list.zip が真になる場合）には入らない（表と分岐からの推定）。
// - 基底の spec（origin/main）を HEAD に当てると、深さ 2 の入れ子を拒否していた旧い期待 1 件（「depth > 1」のテスト）だけが落ちる（要件 2 (d) で改めた期待値）。残りの旧テストは HEAD で通る。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  binariesOf,
  extraInstallers,
  extractExtra,
  innoName,
  installerBinaries,
  lockKeyForName,
} from '../tools/external-inputs/extract.mjs';
import { crc32, innoFiles, innoVersion } from '../tools/external-inputs/inno.mjs';
import { detectExternalGroups } from '../tools/harness/worker/route.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');

/** Minimal synthetic PE32+ binary with one import DLL */
function synthPe(dll = 'KERNEL32.dll') {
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
  b.write('.text', s, 'latin1'); // 7-Zip lists a PE's sections as items (a loader has only those, see isPeLoader)
  b.writeUInt32LE(0x200, s + 8);
  b.writeUInt32LE(0x1000, s + 12);
  b.writeUInt32LE(0x200, s + 16);
  b.writeUInt32LE(0x200, s + 20);
  b.writeUInt32LE(0x1100, 0x200 + 12);
  b.write(`${dll}\0`, 0x300, 'latin1');
  return b;
}

/** Synthetic Inno Setup 6.0.0 (u) installer (32-bit offset table, CRC32 chunks, LZMA1-compressed payload, SHA-1 location hash) */
function synthInno600(destName, payload, { setupIdText = 'Inno Setup Setup Data (6.0.0) (u)', hashOverride = null } = {}) {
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
      c.writeUInt32LE(crc32(piece), 0);
      chunks.push(c, piece);
    }
    const body = Buffer.concat(chunks);
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length, 0);
    head[4] = 0; // uncompressed block
    const hcrc = Buffer.alloc(4);
    hcrc.writeUInt32LE(crc32(head), 0);
    return Buffer.concat([hcrc, head, body]);
  };
  const lzmaRes = spawnSync('xz', ['--format=lzma', '-c'], { input: payload });
  if (lzmaRes.status !== 0) throw new Error(`xz failed: ${lzmaRes.stderr}`);
  const compPayload = Buffer.concat([lzmaRes.stdout.subarray(0, 5), lzmaRes.stdout.subarray(13)]);

  const b1Parts = [];
  for (let i = 0; i < 30; i++) b1Parts.push(strBuf('', 'utf16le'));
  for (let i = 0; i < 4; i++) b1Parts.push(strBuf('', 'latin1'));
  const counts = Buffer.alloc(64);
  counts.writeInt32LE(1, 7 * 4); // numFile = 1
  counts.writeInt32LE(1, 8 * 4); // numLoc = 1
  b1Parts.push(counts);
  const fixed = Buffer.alloc(103);
  fixed[84] = 3; // cmLZMA
  b1Parts.push(fixed);
  b1Parts.push(strBuf('src', 'utf16le'), strBuf(destName, 'utf16le'));
  for (let i = 2; i < 10; i++) b1Parts.push(strBuf('', 'utf16le'));
  const feTail = Buffer.alloc(43);
  feTail.writeInt32LE(0, 20); // loc = 0
  b1Parts.push(feTail);
  const b1 = wrapBlock(Buffer.concat(b1Parts));

  const loc = Buffer.alloc(74);
  loc.writeBigInt64LE(BigInt(payload.length), 20);
  loc.writeBigInt64LE(BigInt(compPayload.length), 28);
  Buffer.from(hashOverride ?? sha1(payload), 'hex').copy(loc, 36);
  loc[72] = 128; // FLAG_CHUNK_COMPRESSED_PRE67, no call transform
  const b2 = wrapBlock(loc);

  const slice = Buffer.concat([Buffer.from('zlb\x1a', 'latin1'), compPayload]);
  const setupId = Buffer.alloc(64);
  setupId.write(setupIdText, 0, 'latin1');
  const offset1 = 0x80;
  const offset0 = offset1 + slice.length;
  const tbl = Buffer.alloc(44);
  Buffer.from([0x72, 0x44, 0x6c, 0x50, 0x74, 0x53, 0xcd, 0xe6, 0xd7, 0x7b, 0x0b, 0x2a]).copy(tbl, 0);
  tbl.writeUInt32LE(1, 12);
  tbl.writeUInt32LE(offset0, 32);
  tbl.writeUInt32LE(offset1, 36);
  tbl.writeUInt32LE(crc32(tbl.subarray(0, 40)), 40);
  return Buffer.concat([Buffer.alloc(0x40), tbl, Buffer.alloc(offset1 - 0x40 - tbl.length), slice, setupId, b1, b2]);
}

/** Synthetic block-compressed Unicode NSIS installer with one VST3 PE */
function synthNsisBlock(dirSeg, fileName, payload) {
  const lzmaBlock = (data) => {
    const result = spawnSync('xz', ['--format=lzma', '-c'], { input: data });
    if (result.status !== 0) throw new Error(`xz failed: ${result.stderr}`);
    const block = Buffer.concat([Buffer.alloc(3), result.stdout.subarray(0, 5), result.stdout.subarray(13)]);
    block.writeUIntLE(block.length - 3, 0, 3);
    return block;
  };
  const nsisRecord = (data) => {
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(data.length));
    return Buffer.concat([len, data]);
  };
  const stub = Buffer.alloc(512);
  stub.write('MZ');
  const first = Buffer.alloc(36);
  first.writeUInt32LE(0x70);
  first.writeUInt32LE(0xdeadbeef, 4);
  first.write('NullsoftInst', 8);
  const dir = `\x03\u809f\\${dirSeg}`;
  const strings = Buffer.from(`${dir}\0${fileName}\0`, 'utf16le');
  const entry = (...words) => {
    const b = Buffer.alloc(36);
    words.forEach((w, i) => b.writeUInt32LE(w, i * 4));
    return b;
  };
  const nameIdx = dir.length + 1;
  const entries = [entry(11, 0, 1), entry(20, 0, nameIdx, 0)];
  const table = Buffer.alloc(68);
  const stringsOff = table.length + entries.length * 36;
  [table.length, entries.length, stringsOff, 0, stringsOff + strings.length].forEach((w, i) => table.writeUInt32LE(w, 20 + i * 4));
  const header = Buffer.concat([table, ...entries, strings]);
  const stream = nsisRecord(payload);
  first.writeUInt32LE(header.length, 20);
  first.writeBigUInt64LE(BigInt(stream.length), 28);
  const parts = [lzmaBlock(nsisRecord(header)), lzmaBlock(stream), Buffer.alloc(11)];
  first.writeUInt32LE(first.length + parts.reduce((acc, b) => acc + b.length, 0), 24);
  return Buffer.concat([stub, first, ...parts]);
}

/** Creates a zip archive at `zipPath` from `{ relPath: Buffer }` entries using 7z */
function makeZip(tmpDir, zipName, filesMap, { store = false, method = null } = {}) {
  const stage = fs.mkdtempSync(path.join(tmpDir, 'stage-'));
  const rels = [];
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = path.join(stage, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    rels.push(rel);
  }
  const zipPath = path.join(tmpDir, zipName);
  const args = [
    'a',
    '-tzip',
    ...(store ? ['-mx=0'] : []),
    ...(method ? [`-mm=${method}`] : []),
    '-bd',
    '--',
    zipPath,
    ...rels,
  ];
  execFileSync('7z', args, { cwd: stage, stdio: ['ignore', 'pipe', 'pipe'] });
  return zipPath;
}

/** Creates a 7z archive at `tmpDir/name` from `{ relPath: Buffer }` entries using 7z (an archive that 7-Zip lists, but that is not a zip) */
function make7z(tmpDir, name, filesMap) {
  const stage = fs.mkdtempSync(path.join(tmpDir, 'stage-'));
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = path.join(stage, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const out = path.join(tmpDir, name);
  execFileSync('7z', ['a', '-t7z', '-bd', '--', out, ...Object.keys(filesMap)], { cwd: stage, stdio: ['ignore', 'pipe', 'pipe'] });
  return out;
}

test('Inno Setup 6.0.0 (u): innoVersion and innoFiles decode & verify SHA-1 and reject ANSI/corrupt', () => {
  const pe = synthPe('USER32.dll');
  const dest = '{code:GetDir|VST3x64}\\ValhallaSupermassive.vst3';
  const buf = synthInno600(dest, pe);
  assert.equal(innoVersion(buf), '6.0.0');
  const files = innoFiles(buf);
  assert.equal(files.length, 1);
  assert.equal(files[0].dest, dest);
  assert.equal(sha256(files[0].data), sha256(pe));

  const badHash = synthInno600(dest, pe, { hashOverride: '0'.repeat(40) });
  assert.throws(() => innoFiles(badHash), /fails its SHA1/);

  const ansi = synthInno600(dest, pe, { setupIdText: 'Inno Setup Setup Data (6.0.0)' });
  assert.throws(() => innoVersion(ansi), /not a supported version/);
});

test('single-.exe-in-.zip unwrapping works cleanly in binariesOf, --file, installerBinaries, and extractExtra (Inno 6.0.0 & block NSIS)', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-test-'));
  const beforeTemps = new Set(fs.readdirSync(ROOT).filter((n) => n.startsWith('.tmp-extract-zip-')));
  try {
    const peInno = synthPe('WINMM.dll');
    const innoDest = '{code:GetDir|VST3x64}\\ValhallaFreqEcho.vst3';
    const innoExe = synthInno600(innoDest, peInno);
    const innoZip = makeZip(tmpDir, 'ValhallaFreqEchoWin_V1_2_0.zip', { 'ValhallaFreqEchoWin_V1_2_0.exe': innoExe });

    // binariesOf unwraps single Inno 6.0.0 .exe inside zip (both deflated and uncompressed stored -mx=0)
    const bins = binariesOf(innoZip);
    assert.equal(bins.length, 1);
    assert.equal(bins[0].path, 'ValhallaFreqEcho.vst3');
    assert.equal(sha256(bins[0].data), sha256(peInno));

    const storedInnoZip = makeZip(tmpDir, 'ValhallaFreqEchoStored.zip', { 'ValhallaFreqEchoWin_V1_2_0.exe': innoExe }, { store: true });
    const storedBins = binariesOf(storedInnoZip);
    assert.equal(storedBins.length, 1);
    assert.equal(storedBins[0].path, 'ValhallaFreqEcho.vst3');
    assert.equal(sha256(storedBins[0].data), sha256(peInno));

    // CLI --file unwraps single Inno 6.0.0 .exe inside zip and emits JSON + TSV
    const outCli = path.join(tmpDir, 'cli-out');
    const tsvCli = path.join(tmpDir, 'cli-out.tsv');
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'tools/external-inputs/extract.mjs'), '--file', innoZip, outCli, '--tsv', tsvCli], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const cliJson = JSON.parse(cli.stdout.trim());
    assert.equal(cliJson.plugin, 'ValhallaFreqEcho');
    assert.equal(cliJson.sha256, sha256(peInno));
    assert.equal(sha256(fs.readFileSync(path.join(outCli, 'valhallafreqecho', 'ValhallaFreqEcho.vst3'))), sha256(peInno));
    assert.match(fs.readFileSync(tsvCli, 'utf8'), /winmm\.dll/);

    // installerBinaries matches innoName(dest) and enforces size + sha256
    const innoRow = {
      plugin: 'Valhalla Freq Echo',
      path: innoName(innoDest),
      bytes: peInno.length,
      sha256: sha256(peInno),
      imports: 'WINMM.dll',
    };
    const matched = installerBinaries(innoZip, [innoRow]);
    assert.deepEqual(matched.map((b) => [b.plugin, b.base, b.sha256]), [['Valhalla Freq Echo', 'ValhallaFreqEcho.vst3', sha256(peInno)]]);
    const storedMatched = installerBinaries(storedInnoZip, [innoRow]);
    assert.deepEqual(storedMatched.map((b) => [b.plugin, b.base, b.sha256]), [['Valhalla Freq Echo', 'ValhallaFreqEcho.vst3', sha256(peInno)]]);
    assert.throws(() => installerBinaries(innoZip, [{ ...innoRow, sha256: '0'.repeat(64) }]), /sha256/);

    // extractExtra verifies lock + unwraps zip-wrapped Inno installer end-to-end
    const extraRoot = path.join(tmpDir, 'extra-root');
    const smallDir = path.join(extraRoot, 'small');
    fs.mkdirSync(smallDir, { recursive: true });
    const zipBytes = fs.readFileSync(innoZip);
    fs.writeFileSync(path.join(smallDir, 'ValhallaFreqEchoWin_V1_2_0.zip'), zipBytes);
    const lockPath = path.join(tmpDir, 'artifacts.lock');
    fs.writeFileSync(lockPath, `installers/ValhallaFreqEchoWin_V1_2_0.zip\t${zipBytes.length}\t${sha256(zipBytes)}\tabcd1234\tValhalla Freq Echo\n`);
    const extraTsvPath = path.join(tmpDir, 'external-extra.tsv');
    fs.writeFileSync(extraTsvPath, `valhalla-freq-echo\tsmall\tinstallers/ValhallaFreqEchoWin_V1_2_0.zip\t${zipBytes.length}\tValhalla Freq Echo\n`);
    const pluginTsvPath = path.join(tmpDir, 'external-plugins.tsv');
    fs.writeFileSync(
      pluginTsvPath,
      [
        'plugin\tinstaller\tformat\tpath\tbytes\tarch\timports\truntime\tnotes\tsha256',
        `Valhalla Freq Echo\tValhallaFreqEchoWin_V1_2_0.zip\tVST3\t${innoName(innoDest)}\t${peInno.length}\tx64\twinmm.dll\t-\t-\t${sha256(peInno)}`,
      ].join('\n') + '\n',
    );
    const extraOut = path.join(tmpDir, 'extra-out');
    assert.equal(extractExtra('small', extraOut, { extraTsvPath, extraDir: extraRoot, lockPath, pluginTsvPath }), 0);
    assert.equal(sha256(fs.readFileSync(path.join(extraOut, 'valhalla-freq-echo', 'ValhallaFreqEcho.vst3'))), sha256(peInno));

    // Single block-compressed NSIS .exe wrapped in zip
    const peNsis = synthPe('GDI32.dll');
    const nsisExe = synthNsisBlock('Demo.vst3\\Contents\\x86_64-win', 'Demo.vst3', peNsis);
    const nsisZip = makeZip(tmpDir, 'demo-nsis.zip', { 'DemoSetup.exe': nsisExe });
    const nsisBins = binariesOf(nsisZip);
    assert.equal(nsisBins.length, 1);
    assert.equal(nsisBins[0].path, 'Demo.vst3/Contents/x86_64-win/Demo.vst3');
    assert.equal(sha256(nsisBins[0].data), sha256(peNsis));
    const nsisRow = { plugin: 'Demo', path: 'Demo.vst3/Contents/x86_64-win/Demo.vst3', bytes: peNsis.length, sha256: sha256(peNsis), imports: 'GDI32.dll' };
    assert.deepEqual(installerBinaries(nsisZip, [nsisRow]).map((b) => b.sha256), [sha256(peNsis)]);

    // Direct .vst3 inside .zip continues working without .exe unwrapping
    const peDirect = synthPe('OLE32.dll');
    const directZip = makeZip(tmpDir, 'direct-vst3.zip', { 'Direct/VST3/Direct.vst3': peDirect });
    assert.deepEqual(binariesOf(directZip).map((b) => [b.path, sha256(b.data)]), [['Direct.vst3', sha256(peDirect)]]);
    const directRow = { plugin: 'Direct', path: 'Direct/VST3/Direct.vst3', bytes: peDirect.length, sha256: sha256(peDirect), imports: 'OLE32.dll' };
    assert.deepEqual(installerBinaries(directZip, [directRow]).map((b) => b.sha256), [sha256(peDirect)]);
    // Partial direct match reports the missing row instead of misrouting into single-.exe unwrap
    const missingDirectRow = { plugin: 'DirectMissing', path: 'Direct/VST3/Missing.vst3', bytes: peDirect.length, sha256: sha256(peDirect) };
    assert.throws(() => installerBinaries(directZip, [directRow, missingDirectRow]), /DirectMissing: Direct\/VST3\/Missing\.vst3 に当たる項目が 0 件/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  const afterTemps = fs.readdirSync(ROOT).filter((n) => n.startsWith('.tmp-extract-zip-') && !beforeTemps.has(n));
  assert.deepEqual(afterTemps, [], 'temporary zip unwrap dirs must be removed');
});

test('single-.exe-in-.zip fails closed on multi-.exe, non-installer zips, and nested zip-in-zip deeper than MAX_DEPTH (2)', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-fail-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const dest = '{code:GetDir|VST3x64}\\ValhallaSpaceModulator.vst3';
    const innoExe = synthInno600(dest, pe);
    const row = { plugin: 'Valhalla Space Modulator', path: innoName(dest), bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };

    // 1. Multi-.exe zip, both installers giving the VST3: two candidates give binaries, so it fails closed
    const multiZip = makeZip(tmpDir, 'multi-exe.zip', { 'a.exe': innoExe, 'b.exe': innoExe });
    assert.throws(() => binariesOf(multiZip), /2 件ある/);
    assert.throws(() => installerBinaries(multiZip, [row]), /2 件ある/);

    // 2a. Non-installer zip (text only, zero .exe / zero .vst3) fails closed: no candidate gives binaries
    const textZip = makeZip(tmpDir, 'readme-only.zip', { 'README.txt': Buffer.from('just docs') });
    assert.throws(() => binariesOf(textZip), /取り出せる \.exe か zip が無い/);
    assert.throws(() => installerBinaries(textZip, [row]), /取り出せる \.exe か zip が無い/);

    // a named .zip that is not a zip, beside another zip: each zip of the level is opened, so the mislabeled one refuses the level
    const docsZip = fs.readFileSync(makeZip(tmpDir, 'mislabeled-docs-src.zip', { 'README.txt': Buffer.from('docs') }));
    const mislabeled = makeZip(tmpDir, 'mislabeled.zip', { 'Setup.zip': innoExe, 'docs.zip': docsZip });
    assert.throws(() => binariesOf(mislabeled), /Setup\.zip は ZIP 形式ではない/);
    assert.throws(() => installerBinaries(mislabeled, [row]), /Setup\.zip は ZIP 形式ではない/);
    // a single zip with no .exe is probed like any zip of its level: one that holds no VST3 gives no candidate, so it is refused
    const singleZip = makeZip(tmpDir, 'single-zip.zip', { 'docs.zip': docsZip });
    assert.throws(() => binariesOf(singleZip), /VST3 を含む zip が 0 件ある/);
    assert.throws(() => installerBinaries(singleZip, [row]), /VST3 を含む zip が 0 件ある/);

    // 2b. Zip wrapping a single non-archive .exe fails closed
    const junkExeZip = makeZip(tmpDir, 'junk-exe.zip', { 'fake.exe': Buffer.from('not an installer binary') });
    assert.throws(() => binariesOf(junkExeZip));
    assert.throws(() => installerBinaries(junkExeZip, [row]));

    // 2c. Zip wrapping a single plain non-installer PE .exe (no archive inside) fails closed: the PE is the zip's one candidate, and it gives no binary
    const plainPeZip = makeZip(tmpDir, 'plain-pe.zip', { 'plain.exe': pe });
    assert.throws(() => binariesOf(plainPeZip), /zip 内の plain\.exe から VST3 バイナリが見つからない/);
    assert.throws(() => installerBinaries(plainPeZip, [row]), /に当たる項目が 0 件ある/);

    // 3a. Zip-in-zip: a PE loader beside its one zip (level 0), whose zip (level 1) holds the installer .exe, read at level 2 (the measured limit)
    const loader = synthPe('USER32.dll');
    const innerZipBytes = fs.readFileSync(makeZip(tmpDir, 'inner.zip', { 'Setup.exe': innoExe }));
    const nestedZip = makeZip(tmpDir, 'nested.zip', { 'Loader.exe': loader, 'inner.zip': innerZipBytes });
    assert.deepEqual(binariesOf(nestedZip).map((b) => b.path), ['ValhallaSpaceModulator.vst3']);
    assert.deepEqual(installerBinaries(nestedZip, [row]).map((b) => b.sha256), [sha256(pe)]);
    // 3b. One level deeper (the installer inside a zip at level 2, read at level 3) fails closed
    const level2 = fs.readFileSync(makeZip(tmpDir, 'level2.zip', { 'Loader.exe': loader, 'inner.zip': innerZipBytes }));
    const deepZip = makeZip(tmpDir, 'deep.zip', { 'Loader.exe': loader, 'level2.zip': level2 });
    assert.throws(() => binariesOf(deepZip), /最大深度 2/);
    assert.throws(() => installerBinaries(deepZip, [row]), /最大深度 2/);

    // 3c. Zip disguised as .exe inside .zip counts as a zip: level 1 is read, and a disguised zip one level deeper fails closed
    const disguisedZip = makeZip(tmpDir, 'disguised-nested.zip', { 'disguised.exe': innerZipBytes });
    assert.deepEqual(installerBinaries(disguisedZip, [row]).map((b) => b.sha256), [sha256(pe)]);
    const disguisedDeepZip = makeZip(tmpDir, 'disguised-deep.zip', { 'disguised.exe': fs.readFileSync(deepZip) });
    assert.throws(() => binariesOf(disguisedDeepZip), /最大深度 2/);
    assert.throws(() => installerBinaries(disguisedDeepZip, [row]), /最大深度 2/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Kilohearts-shaped chain (loader + payload.dat zip > windows.zip > VST3 items) is read to its items; a zip one level deeper is refused', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-chain-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const vst3Name = 'Synth Chain.vst3_64';
    const loader = synthPe('USER32.dll');
    const row = { plugin: 'Synth Chain', path: `extracted/Synth Chain Installer/windows/${vst3Name}`, bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const preset = fs.readFileSync(makeZip(tmpDir, 'preset-src.zip', { 'README.txt': Buffer.from('preset') }));
    // windows.zip holds the VST3 items at its root; windowsDeep also holds a VST3 that the row does not name, and a zip that must not be read (depth 3)
    const windowsZip = fs.readFileSync(makeZip(tmpDir, 'windows-src.zip', { [vst3Name]: pe, 'HeartCore.core_64': Buffer.from('core') }));
    const windowsDeep = fs.readFileSync(makeZip(tmpDir, 'windows-deep-src.zip', { 'Other Synth.vst3_64': pe, 'deep.zip': windowsZip }));
    // the payload holds a sibling preset zip beside windows.zip, as the measured payload.dat (89 zips) does
    const payloadOf = (windows) => fs.readFileSync(makeZip(fs.mkdtempSync(path.join(tmpDir, 'payload-')), 'payload-src.zip', {
      'windows.zip/0123456789abcdef': windows,
      'presets.zip/fedcba9876543210': preset,
      'index.json': Buffer.from('{}\n'),
    }));
    const outerOf = (payload, dir) => makeZip(fs.mkdtempSync(path.join(tmpDir, `${dir}-`)), 'Synth Chain Installer.zip', { 'Loader Stub.exe': loader, 'payload.dat': payload });

    const outer = outerOf(payloadOf(windowsZip), 'ok');
    assert.deepEqual(installerBinaries(outer, [row]).map((b) => [b.plugin, b.base, b.sha256]), [['Synth Chain', vst3Name, sha256(pe)]]);
    assert.deepEqual(binariesOf(outer).map((b) => [b.path, sha256(b.data)]), [[vst3Name, sha256(pe)]]);
    assert.throws(() => installerBinaries(outer, [{ ...row, sha256: '0'.repeat(64) }]), /sha256/);

    // the row names no item of windows.zip, and windows.zip holds a zip inside: that zip would be level 3, so it is refused
    const outerDeep = outerOf(payloadOf(windowsDeep), 'deep');
    assert.throws(() => installerBinaries(outerDeep, [row]), /最大深度 2/);

    // payload.dat with no loader beside it is a single zip with no .exe; its VST3 items are one zip deeper (windows.zip), so it holds none at its top and is refused
    // windows.zip holds a zip under another name (deep.bin): the same depth 3 by content, refused although the row names its VST3 item
    const windowsAlias = fs.readFileSync(makeZip(tmpDir, 'windows-alias-src.zip', { [vst3Name]: pe, 'deep.bin': windowsZip }));
    assert.throws(() => installerBinaries(outerOf(payloadOf(windowsAlias), 'alias'), [row]), /最大深度 2/);

    const noLoader = makeZip(fs.mkdtempSync(path.join(tmpDir, 'no-loader-')), 'Synth Chain Installer.zip', { 'payload.dat': payloadOf(windowsZip) });
    assert.throws(() => installerBinaries(noLoader, [row]), /VST3 を含む zip が 0 件ある/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('nested levels reject multiple archive candidates and preserve single-exe wrappers with unrelated data', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-level-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const vst3Name = 'Synth Level.vst3';
    const row = { plugin: 'Synth Level', path: `extracted/Synth Level Installer/${vst3Name}`, bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const vst3Zip = fs.readFileSync(makeZip(tmpDir, 'level-vst3-src.zip', { [vst3Name]: pe }));
    const docsZip = fs.readFileSync(makeZip(tmpDir, 'level-docs-src.zip', { 'README.txt': Buffer.from('docs') }));
    const outerOf = (entries) => makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-')), 'Synth Level Installer.zip', entries);

    // two zips that both give the VST3 are refused: the level cannot say which one it takes
    const twoGive = outerOf({ 'first.zip': vst3Zip, 'second.zip': vst3Zip });
    assert.throws(() => installerBinaries(twoGive, [row]), /2 件ある/);
    assert.throws(() => binariesOf(twoGive), /2 件ある/);

    // a zip without the VST3 (docs) beside the one that gives it is not a candidate: the level takes the one zip that holds VST3 binaries
    const twoZips = outerOf({ 'first.zip': vst3Zip, 'docs.zip': docsZip });
    assert.deepEqual(installerBinaries(twoZips, [row]).map((b) => b.sha256), [sha256(pe)]);
    assert.deepEqual(binariesOf(twoZips).map((b) => [b.path, sha256(b.data)]), [[vst3Name, sha256(pe)]]);

    // an installer .exe beside a named zip is two candidates, refused; the installer alone is taken
    const innoDest = '{code:GetDir|VST3x64}\\Synth Level.vst3';
    const innoExe = synthInno600(innoDest, pe);
    const innoRow = { plugin: 'Synth Level', path: innoName(innoDest), bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    assert.throws(() => installerBinaries(outerOf({ 'Setup.exe': innoExe, 'docs.zip': docsZip }), [innoRow]), /2 件ある/);
    assert.deepEqual(installerBinaries(outerOf({ 'Setup.exe': innoExe }), [innoRow]).map((b) => b.sha256), [sha256(pe)]);
    // a PE loader (no archive inside) beside the one zip takes the zip
    const loader = synthPe('USER32.dll');
    assert.deepEqual(installerBinaries(outerOf({ 'Loader.exe': loader, 'level.zip': vst3Zip }), [row]).map((b) => b.sha256), [sha256(pe)]);
    // the same by content: a zip-format item beside a PE loader is its one zip, whatever its name
    assert.deepEqual(installerBinaries(outerOf({ 'Loader.exe': loader, 'data.bin': vst3Zip }), [row]).map((b) => b.sha256), [sha256(pe)]);
    // a PE loader beside two zips that both give the VST3 is refused: the level cannot say which zip it takes
    assert.throws(() => installerBinaries(outerOf({ 'Loader.exe': loader, 'first.zip': vst3Zip, 'second.zip': vst3Zip }), [row]), /ローダーと並存できる zip は 1 件だけ/);

    // a level takes at most one .exe: two loaders beside the zip, or two loaders alone, are refused
    assert.throws(() => installerBinaries(outerOf({ 'Loader A.exe': loader, 'Loader B.exe': loader, 'level.zip': vst3Zip }), [row]), /zip 内の \.exe が 2 件ある/);
    assert.throws(() => installerBinaries(outerOf({ 'Loader A.exe': loader, 'Loader B.exe': loader }), [row]), /zip 内の \.exe が 2 件ある/);
    // An installer beside a loader is still two .exe entries. An unrelated data file is not a candidate in a single-exe wrapper.
    assert.throws(() => installerBinaries(outerOf({ 'Setup.exe': innoExe, 'Loader.exe': loader }), [innoRow]), /zip 内の \.exe が 2 件ある/);
    const withData = outerOf({ 'Setup.exe': innoExe, 'data.bin': vst3Zip });
    // a zip-format item beside an installer .exe is an archive of the level (spec rule (a)), whatever its name: the installer and the zip are two candidates, so it is refused
    assert.throws(() => installerBinaries(withData, [innoRow]), /併存は拒否/);
    assert.throws(() => binariesOf(withData), /併存は拒否/);
    const withPayload = outerOf({ 'Setup.exe': innoExe, 'payload.dat': vst3Zip });
    assert.throws(() => installerBinaries(withPayload, [innoRow]), /併存は拒否/);
    assert.throws(() => binariesOf(withPayload), /併存は拒否/);
    // data that is not in zip format beside an installer .exe stays data: the installer is taken
    const withText = outerOf({ 'Setup.exe': innoExe, 'data.bin': Buffer.from('not a zip') });
    assert.deepEqual(installerBinaries(withText, [innoRow]).map((b) => b.sha256), [sha256(pe)]);
    assert.deepEqual(binariesOf(withText).map((b) => [b.path, sha256(b.data)]), [[vst3Name, sha256(pe)]]);
    // a single zip with no .exe beside it is taken when it holds the VST3 (exactly one zip of the level holds it), and its items are read as the row names them
    assert.deepEqual(installerBinaries(outerOf({ 'level.zip': vst3Zip }), [row]).map((b) => b.sha256), [sha256(pe)]);
    assert.deepEqual(installerBinaries(outerOf({ 'Setup.exe': innoExe }), [innoRow]).map((b) => b.sha256), [sha256(pe)]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('measured Kilohearts layout (loader + payload.dat, 88 preset zips + windows.zip) extracts its VST3 items; the fail-closed refusals hold', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-measured-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const vst3Name = 'Synth Measured.vst3_64';
    const row = { plugin: 'Synth Measured', path: `extracted/Kilohearts Offline Installer/windows/${vst3Name}`, bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const loader = synthPe('USER32.dll');
    const windows = fs.readFileSync(makeZip(tmpDir, 'windows-src.zip', { [vst3Name]: pe, 'Synth Measured.vst2_64': Buffer.from('vst2') }));
    const preset = fs.readFileSync(makeZip(tmpDir, 'preset-src.zip', { 'README.txt': Buffer.from('preset') }));
    const expected = [['Synth Measured', vst3Name, sha256(pe)]];
    const got = (inst, rows = [row]) => installerBinaries(inst, rows).map((b) => [b.plugin, b.base, b.sha256]);
    const payloadWith = (entries) => makeZip(fs.mkdtempSync(path.join(tmpDir, 'payload-')), 'payload.dat', { ...entries, 'index.json': Buffer.from('{}\n') });
    const presets = Object.fromEntries(Array.from({ length: 88 }, (_, i) => [`preset-${i}.zip/0123456789abcdef`, preset]));
    const payloadRow = { ...row, path: `extracted/payload/windows/${vst3Name}` };

    // level 1 alone: 2 sibling zips, windows.zip (the VST3 items) and a preset zip with none: the level takes windows.zip
    const payloadOnly = makeZip(fs.mkdtempSync(path.join(tmpDir, 'payload-only-')), 'payload.dat', {
      'windows.zip/1ccb1df8c8f10745': windows,
      'preset.zip/0123456789abcdef': preset,
      'index.json': Buffer.from('{}\n'),
    });
    assert.deepEqual(got(payloadOnly, [payloadRow]), expected);

    // level 0 as measured: a PE loader (sections only, no archive) beside payload.dat takes payload.dat; level 1 has 89 zips, and 7-Zip lists each one:
    // only windows.zip holds VST3 binaries, so it is the one taken
    const payloadMeasured = payloadWith({ ...presets, 'windows.zip/1ccb1df8c8f10745': windows });
    const outer = makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-')), 'Kilohearts Offline Installer.zip', { 'Kilohearts Installer.exe': loader, 'payload.dat': fs.readFileSync(payloadMeasured) });
    assert.deepEqual(got(outer, [row]), expected);
    assert.deepEqual(binariesOf(outer).map((b) => [b.path, sha256(b.data)]), [[vst3Name, sha256(pe)]]);
    assert.deepEqual(binariesOf(payloadMeasured).map((b) => [b.path, sha256(b.data)]), [[vst3Name, sha256(pe)]]);

    // the loader beside a payload with two zips gives the rows through the installer folder; a wrong sha256 still refuses it
    const outerOne = makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-one-')), 'Kilohearts Offline Installer.zip', { 'Kilohearts Installer.exe': loader, 'payload.dat': fs.readFileSync(payloadOnly) });
    assert.deepEqual(got(outerOne, [row]), expected);
    assert.throws(() => installerBinaries(outerOne, [{ ...row, sha256: '0'.repeat(64) }]), /sha256/);

    // payload.dat with no loader beside it is a single zip with no .exe; its VST3 items are one zip deeper, so it holds none at its top and is refused
    const noLoader = makeZip(fs.mkdtempSync(path.join(tmpDir, 'no-loader-')), 'Kilohearts Offline Installer.zip', { 'payload.dat': fs.readFileSync(payloadMeasured) });
    assert.throws(() => got(noLoader, [row]), /VST3 を含む zip が 0 件ある/);

    // a different row folder names no item of windows.zip: its VST3 items are not the row, and it holds no zip to read, so the row mismatch is reported
    assert.throws(() => got(outer, [{ ...row, path: `extracted/Kilohearts Offline Installer/other/${vst3Name}` }]), /に当たる項目が 0 件/);

    // two siblings that both give VST3 binaries: the level cannot say which one it takes
    const twoWindows = payloadWith({ ...presets, 'windows.zip/1ccb1df8c8f10745': windows, 'windows-b.zip/0123456789abcdef': windows });
    assert.throws(() => binariesOf(twoWindows), /VST3 を含む zip が 2 件ある/);
    assert.throws(() => got(makeZip(fs.mkdtempSync(path.join(tmpDir, 'two-')), 'Kilohearts Offline Installer.zip', { 'Kilohearts Installer.exe': loader, 'payload.dat': fs.readFileSync(twoWindows) }), [row]), /2 件ある/);

    // no sibling gives VST3 binaries: nothing is taken
    const noWindows = payloadWith(presets);
    assert.throws(() => binariesOf(noWindows), /VST3 を含む zip が 0 件ある/);

    // a sibling that 7-Zip cannot read refuses its level, even when another sibling gives the VST3 (the level is not taken unchecked)
    const brokenBytes = fs.readFileSync(makeZip(tmpDir, 'broken-src.zip', { 'docs.txt': Buffer.from('broken-sibling-body') }, { store: true }));
    const at = brokenBytes.indexOf(Buffer.from('broken-sibling-body'));
    assert.ok(at >= 0);
    brokenBytes[at] ^= 0x20;
    const brokenPayload = payloadWith({ ...presets, 'windows.zip/1ccb1df8c8f10745': windows, 'broken.zip/0123456789abcdef': brokenBytes });
    assert.throws(() => binariesOf(brokenPayload), /を 7-Zip で一覧・検査できない/);

    // depth 3: windows.zip holds a VST3 the row does not name, and a zip inside it; that zip would be level 3, so windows.zip is refused
    const deepWindows = fs.readFileSync(makeZip(tmpDir, 'deep-windows-src.zip', { 'Other Measured.vst3_64': pe, 'deep.zip': windows }));
    const outerDeep = makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-deep-')), 'Kilohearts Offline Installer.zip', {
      'Kilohearts Installer.exe': loader,
      'payload.dat': fs.readFileSync(payloadWith({ ...presets, 'windows.zip/1ccb1df8c8f10745': deepWindows })),
    });
    assert.throws(() => got(outerDeep, [row]), /最大深度 2/);

    // depth 3 beside a direct match: windows.zip holds the row's own VST3 and a zip inside it, so it is refused although the row names an item of it
    const directDeep = fs.readFileSync(makeZip(tmpDir, 'direct-deep-src.zip', { [vst3Name]: pe, 'deep.zip': windows }));
    const outerDirectDeep = makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-direct-deep-')), 'Kilohearts Offline Installer.zip', {
      'Kilohearts Installer.exe': loader,
      'payload.dat': fs.readFileSync(payloadWith({ ...presets, 'windows.zip/1ccb1df8c8f10745': directDeep })),
    });
    assert.throws(() => got(outerDirectDeep, [row]), /最大深度 2/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a top-level file or a root folder named as the installer does not double its folder in the item paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-name-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const vst3Name = 'Synth Name.vst3_64';
    const row = { plugin: 'Synth Name', path: `extracted/Synth Name Installer/windows/${vst3Name}`, bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const loader = synthPe('USER32.dll');
    const windows = fs.readFileSync(makeZip(tmpDir, 'windows-src.zip', { [vst3Name]: pe }));
    const preset = fs.readFileSync(makeZip(tmpDir, 'name-preset-src.zip', { 'README.txt': Buffer.from('preset') }));
    const payload = fs.readFileSync(makeZip(tmpDir, 'payload-src.zip', { 'windows.zip/0123456789abcdef': windows, 'presets.zip/fedcba9876543210': preset, 'index.json': Buffer.from('{}\n') }));
    const outerOf = (entries) => makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-')), 'Synth Name Installer.zip', entries);
    const expected = [['Synth Name', vst3Name, sha256(pe)]];

    // the payload zip is a top-level file of the installer, beside its PE loader: its folder is not added to the item paths
    const topLevel = outerOf({ 'Loader.exe': loader, 'payload.dat': payload });
    assert.deepEqual(installerBinaries(topLevel, [row]).map((b) => [b.plugin, b.base, b.sha256]), expected);

    // the installer's root folder holds the loader and the payload zip: the folder is not added twice
    const sameFolder = outerOf({ 'Synth Name Installer/Loader.exe': loader, 'Synth Name Installer/payload.dat': payload });
    assert.deepEqual(installerBinaries(sameFolder, [row]).map((b) => [b.plugin, b.base, b.sha256]), expected);

    // a PE loader named as the installer ("Synth Name Installer.exe") beside its one payload zip takes the payload zip
    const sameFile = outerOf({ 'Synth Name Installer.exe': loader, 'payload.dat': payload });
    assert.deepEqual(installerBinaries(sameFile, [row]).map((b) => [b.plugin, b.base, b.sha256]), expected);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a dotted folder of an archive is named as the rows name it: "Synth 1.5.zip/<hash>" is the folder "Synth 1.5", not "Synth 1"', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-dot-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const vst3Name = 'Synth Dot.vst3';
    const row = { plugin: 'Synth Dot', path: `extracted/Synth Dot Installer/Synth 1.5/${vst3Name}`, bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const inner = fs.readFileSync(makeZip(tmpDir, 'dot-src.zip', { [vst3Name]: pe }));
    const outer = makeZip(fs.mkdtempSync(path.join(tmpDir, 'outer-')), 'Synth Dot Installer.zip', {
      'Loader.exe': synthPe('USER32.dll'),
      'Synth 1.5.zip/0123456789abcdef': inner,
      'index.json': Buffer.from('{}\n'),
    });
    assert.deepEqual(installerBinaries(outer, [row]).map((b) => [b.plugin, b.base, b.sha256]), [['Synth Dot', vst3Name, sha256(pe)]]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a single .exe wrapper that 7-Zip lists is read with its own item paths: no outer folder is added, so "Foo 1.0/data/Foo.vst3" names "data/Foo.vst3"', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-raw-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const row = { plugin: 'Foo', path: 'Foo 1.0/data/Foo.vst3', bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const wrapped = fs.readFileSync(make7z(tmpDir, 'foo-wrapped.7z', { 'data/Foo.vst3': pe }));
    const outer = makeZip(tmpDir, 'Foo.zip', { 'Foo.exe': wrapped });
    assert.deepEqual(installerBinaries(outer, [row]).map((b) => [b.plugin, b.base, b.sha256]), [['Foo', 'Foo.vst3', sha256(pe)]]);
    assert.deepEqual(binariesOf(outer).map((b) => [b.path, sha256(b.data)]), [['data/Foo.vst3', sha256(pe)]]);
    // the row must still name the item: a row with another folder is refused, not taken
    assert.throws(() => installerBinaries(outer, [{ ...row, path: 'Bar 1.0/data/Bar.vst3' }]), /に当たる項目が 0 件/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a candidate that 7-Zip cannot extract refuses its level, whether it is an .exe or a zip', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-corrupt-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const vst3Name = 'Synth Corrupt.vst3';
    const row = { plugin: 'Synth Corrupt', path: `extracted/Synth Corrupt Installer/${vst3Name}`, bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const flipByte = (file, data) => {
      const bytes = fs.readFileSync(file);
      const at = bytes.indexOf(data);
      assert.ok(at >= 0);
      bytes[at] ^= 0x20;
      fs.writeFileSync(file, bytes);
    };
    // the level's one candidate is a stored Setup.exe with one byte changed: its CRC fails in 7-Zip, so the level is refused and nothing is taken
    const body = Buffer.from('corrupt-installer-body');
    const exeLevel = makeZip(tmpDir, 'Synth Corrupt Installer.zip', { 'Setup.exe': body }, { store: true });
    flipByte(exeLevel, body);
    assert.throws(() => binariesOf(exeLevel), /Command failed: 7z x -so/);
    assert.throws(() => installerBinaries(exeLevel, [row]), /Command failed: 7z x -so/);

    // the level's one candidate is a stored zip whose VST3 has one byte changed: the zip is read through its items, so its CRC fails the same way
    const vst3Src = makeZip(tmpDir, 'corrupt-level-vst3-src.zip', { [vst3Name]: pe }, { store: true });
    flipByte(vst3Src, pe);
    const zipLevel = makeZip(fs.mkdtempSync(path.join(tmpDir, 'zip-level-')), 'Synth Corrupt Installer.zip', { 'Loader.exe': synthPe('USER32.dll'), 'level.zip': fs.readFileSync(vst3Src) }, { store: true });
    assert.throws(() => installerBinaries(zipLevel, [row]), /Command failed: 7z x -so/);
    assert.throws(() => binariesOf(zipLevel), /Command failed: 7z x -so/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('an unreadable item beside an installer .exe refuses the level (its zip-format test fails), and so does a failed candidate probe', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-data-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const innoDest = '{code:GetDir|VST3x64}\\Synth Data.vst3';
    const innoRow = { plugin: 'Synth Data', path: innoName(innoDest), bytes: pe.length, sha256: sha256(pe), imports: 'KERNEL32.dll' };
    const body = Buffer.from('corrupt-data-file-body');
    const corrupt = (zip) => {
      const bytes = fs.readFileSync(zip);
      const at = bytes.indexOf(body);
      assert.ok(at >= 0);
      bytes[at] ^= 0x20;
      fs.writeFileSync(zip, bytes);
      return zip;
    };
    // an item beside an installer .exe is read by its head to tell whether it is a zip, so an unreadable one refuses the level (fail closed), as a probed zip does
    const beside = corrupt(makeZip(tmpDir, 'Synth Data Installer.zip', { 'Setup.exe': synthInno600(innoDest, pe), 'index.json': body }, { store: true }));
    assert.throws(() => installerBinaries(beside, [innoRow]), /index\.json を 7-Zip で読めない/);
    assert.throws(() => binariesOf(beside), /index\.json を 7-Zip で読めない/);
    const intact = makeZip(tmpDir, 'Synth Data Intact.zip', { 'Setup.exe': synthInno600(innoDest, pe), 'index.json': Buffer.from('{}\n') });
    assert.deepEqual(installerBinaries(intact, [innoRow]).map((b) => b.sha256), [sha256(pe)]);
    assert.deepEqual(binariesOf(intact).map((b) => [b.path, sha256(b.data)]), [['Synth Data.vst3', sha256(pe)]]);
    const probed = corrupt(makeZip(tmpDir, 'probe.zip', { 'index.json': body }, { store: true }));
    assert.throws(() => installerBinaries(probed, [innoRow]), /index\.json を 7-Zip で読めない/);
    assert.throws(() => binariesOf(probed), /index\.json を 7-Zip で読めない/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L-133/L-137 catalog & lock: extraInstallers/lockKeyForName resolve Valhalla + Chroma small-group rows', () => {
  const extraTsv = fs.readFileSync(path.join(ROOT, 'ci/external-extra.tsv'), 'utf8');
  const lockText = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');

  const small = extraInstallers(extraTsv, 'small');
  assert.equal(small.length, 10);
  const expected = [
    ['valhalla-freq-echo', 'installers/ValhallaFreqEchoWin_V1_2_0.zip', 'ValhallaFreqEchoWin_V1_2_0.zip', '2958965'],
    ['valhalla-space-modulator', 'installers/ValhallaSpaceModulatorWin_1_1_6v3.zip', 'ValhallaSpaceModulatorWin_1_1_6v3.zip', '2994548'],
    ['valhalla-supermassive', 'installers/ValhallaSupermassiveWin_V6_0_1.zip', 'ValhallaSupermassiveWin_V6_0_1.zip', '3159342'],
    ['chroma', 'installers/Chroma.vst3.zip', 'Chroma.vst3.zip', '4520977'],
  ];
  const lockMap = new Map(
    lockText.split(/\r?\n/).filter((ln) => ln && !ln.startsWith('#')).map((ln) => {
      const cols = ln.split('\t');
      return [cols[0], cols];
    }),
  );
  for (const [slug, key, name, size] of expected) {
    assert.deepEqual(
      small.find((x) => x.slug === slug),
      { group: 'small', slug, key, name },
    );
    assert.equal(lockKeyForName(lockText, name), key);
    const lockCols = lockMap.get(key);
    assert.ok(lockCols, `missing ci/artifacts.lock row for ${key}`);
    assert.equal(lockCols[1], size);
    assert.match(lockCols[2], /^[0-9a-f]{64}$/);
    assert.match(lockCols[3], /^[0-9a-f]{32}$/);
  }
});

test('L-137 direct .vst3.zip LZMA bundle extraction works cleanly in binariesOf, installerBinaries, and extractExtra', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-chroma-vst3-zip-test-'));
  try {
    const peChroma = synthPe('dxgi.dll');
    const relPath = 'Chroma.vst3/Contents/x86_64-win/Chroma.vst3';
    const zipPath = makeZip(
      tmpDir,
      'Chroma.vst3.zip',
      {
        'Chroma.vst3/Contents/Resources/moduleinfo.json': Buffer.from('{"Name":"Chroma","Version":"1.2.0"}\n'),
        [relPath]: peChroma,
      },
      { method: 'LZMA' },
    );

    const bins = binariesOf(zipPath);
    assert.equal(bins.length, 1);
    assert.equal(bins[0].path, relPath);
    assert.equal(sha256(bins[0].data), sha256(peChroma));

    // Un-inventoried archive returns empty cleanly so existing small-group extracts never fail before Task inventory
    assert.deepEqual(installerBinaries(zipPath, []), []);

    const row = {
      plugin: 'Chroma',
      path: relPath,
      bytes: peChroma.length,
      sha256: sha256(peChroma),
      imports: 'dxgi.dll',
    };
    const matched = installerBinaries(zipPath, [row]);
    assert.deepEqual(
      matched.map((b) => [b.plugin, b.base, b.sha256]),
      [['Chroma', 'Chroma.vst3', sha256(peChroma)]],
    );

    // Full extractExtra flow with synthetic ci/external-extra.tsv + ci/artifacts.lock + inputs/external-plugins.tsv
    const extraDir = path.join(tmpDir, 'external-extra');
    const smallDir = path.join(extraDir, 'small');
    fs.mkdirSync(smallDir, { recursive: true });
    const zipBytes = fs.readFileSync(zipPath);
    fs.writeFileSync(path.join(smallDir, 'Chroma.vst3.zip'), zipBytes);
    const lockPath = path.join(tmpDir, 'artifacts.lock');
    fs.writeFileSync(
      lockPath,
      `installers/Chroma.vst3.zip\t${zipBytes.length}\t${sha256(zipBytes)}\tabcd1234\tChroma 1.2.0 (VST3 zip)\n`,
    );
    const extraTsvPath = path.join(tmpDir, 'external-extra.tsv');
    fs.writeFileSync(
      extraTsvPath,
      `chroma\tsmall\tinstallers/Chroma.vst3.zip\t${zipBytes.length}\tChroma 1.2.0 (VST3 zip)\n`,
    );
    const pluginTsvPath = path.join(tmpDir, 'external-plugins.tsv');
    fs.writeFileSync(
      pluginTsvPath,
      [
        '名前\t提供元の zip\t形式\tPE の相対パス\t大きさ\tSizeOfImage\timport の DLL\tAVX 系の mnemonic の数\tlift の見込み\tsha256',
        `Chroma\tChroma.vst3.zip\tVST3\t${relPath}\t${peChroma.length}\t1024\tdxgi.dll\t-\t-\t${sha256(peChroma)}`,
      ].join('\n') + '\n',
    );
    const extraOut = path.join(tmpDir, 'out-extra');
    assert.equal(extractExtra('small', extraOut, { extraTsvPath, extraDir, lockPath, pluginTsvPath }), 0);
    assert.equal(sha256(fs.readFileSync(path.join(extraOut, 'chroma', 'Chroma.vst3'))), sha256(peChroma));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L-133/L-137 model-router: detectExternalGroups routes Valhalla + Chroma to small and excludes Razer Chroma / Non-Goals', () => {
  for (const name of [
    'Valhalla Freq Echo',
    'ValhallaFreqEcho',
    'Valhalla Space Modulator',
    'ValhallaSpaceModulator',
    'Valhalla Supermassive',
    'ValhallaSupermassive',
    'Chroma.vst3',
    'Chroma.vst3.zip',
    'Chroma VST3',
    'Chroma 外部プラグイン',
    'Xynth Chroma',
  ]) {
    assert.deepEqual(
      detectExternalGroups({ title: `${name} 統合`, body: `${name} を統合する。` }),
      ['small'],
      `expected ['small'] for ${name}`,
    );
    assert.deepEqual(
      detectExternalGroups({
        title: '汎用オーディオバッファ修正',
        body: `バッファ処理を修正する。\n\n## Non-Goals\n- ${name} は対象外。\n`,
      }),
      [],
      `Non-Goals must exclude ${name}`,
    );
  }
  assert.deepEqual(
    detectExternalGroups({
      title: 'Valhalla Freq Echo・Valhalla Space Modulator・Valhalla Supermassive の PE 登録',
      body: 'lift/out-app/external-extra/small/ から 3 件を登録する。\n\n## 非目標と不変条件\n- Massive XL と Softube は対象外。\n',
    }),
    ['small'],
  );
  // Built-in Razer Chroma and generic graphics/audio words must not trigger small
  assert.deepEqual(
    detectExternalGroups({
      title: '内蔵エフェクト Razer Chroma を、1 プラグイン 1 wasm で起動後に届ける',
      body: 'Razer Chroma プラグインを lift する。',
    }),
    [],
  );
  assert.deepEqual(
    detectExternalGroups({
      title: 'Delay echo modulator effect fix',
      body: 'Avoid supermassive buffer spikes, chroma subsampling drift, and valhalla reference note.',
    }),
    [],
  );
});
