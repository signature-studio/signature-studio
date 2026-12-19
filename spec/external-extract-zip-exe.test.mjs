#!/usr/bin/env node
// spec/external-extract-zip-exe.test.mjs : pure-repo synthetic unit tests for L-133:
// - Inno Setup 6.0.0 (u) parsing & fail-closed validation
// - Single-.exe-in-.zip unwrapping (max recursion depth 1, fail-closed on multi-.exe, non-installer, and nested zip-in-zip)
// - ci/external-extra.tsv + ci/artifacts.lock (extraInstallers / lockKeyForName) for the 3 new Valhalla small-group entries
// - model-router.mjs detectExternalGroups() matching & Non-Goals exclusion for Valhalla Freq Echo, Space Modulator, Supermassive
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

test('single-.exe-in-.zip fails closed on multi-.exe, non-installer zips, and nested zip-in-zip depth > 1', () => {
  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-zip-exe-fail-'));
  try {
    const pe = synthPe('KERNEL32.dll');
    const dest = '{code:GetDir|VST3x64}\\ValhallaSpaceModulator.vst3';
    const innoExe = synthInno600(dest, pe);
    const row = { plugin: 'Valhalla Space Modulator', path: innoName(dest), bytes: pe.length, sha256: sha256(pe) };

    // 1. Multi-.exe zip fails closed
    const multiZip = makeZip(tmpDir, 'multi-exe.zip', { 'a.exe': innoExe, 'b.exe': innoExe });
    assert.throws(() => binariesOf(multiZip), /単一 \.exe/);
    assert.throws(() => installerBinaries(multiZip, [row]), /単一 \.exe/);

    // 2a. Non-installer zip (text only, zero .exe / zero .vst3) fails closed
    const textZip = makeZip(tmpDir, 'readme-only.zip', { 'README.txt': Buffer.from('just docs') });
    assert.throws(() => binariesOf(textZip), /単一 \.exe/);
    assert.throws(() => installerBinaries(textZip, [row]), /単一 \.exe/);

    // 2b. Zip wrapping a single non-archive .exe fails closed
    const junkExeZip = makeZip(tmpDir, 'junk-exe.zip', { 'fake.exe': Buffer.from('not an installer binary') });
    assert.throws(() => binariesOf(junkExeZip));
    assert.throws(() => installerBinaries(junkExeZip, [row]));

    // 2c. Zip wrapping a single plain non-installer PE .exe (no VST3 inside) fails closed
    const plainPeZip = makeZip(tmpDir, 'plain-pe.zip', { 'plain.exe': pe });
    assert.throws(() => binariesOf(plainPeZip), /VST3 バイナリが見つからない/);
    assert.throws(() => installerBinaries(plainPeZip, [row]), /0 件/);

    // 3a. Nested zip-in-zip (explicit .zip inside .zip) fails closed at depth limit 1
    const innerZipPath = makeZip(tmpDir, 'inner.zip', { 'Setup.exe': innoExe });
    const innerZipBytes = fs.readFileSync(innerZipPath);
    const nestedZip = makeZip(tmpDir, 'nested.zip', { 'inner.zip': innerZipBytes });
    assert.throws(() => binariesOf(nestedZip), /最大深度 1/);
    assert.throws(() => installerBinaries(nestedZip, [row]), /最大深度 1/);

    // 3b. Nested zip disguised as .exe inside .zip fails closed at depth limit 1
    const disguisedZip = makeZip(tmpDir, 'disguised-nested.zip', { 'disguised.exe': innerZipBytes });
    assert.throws(() => binariesOf(disguisedZip), /最大深度 1/);
    assert.throws(() => installerBinaries(disguisedZip, [row]), /最大深度 1/);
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
