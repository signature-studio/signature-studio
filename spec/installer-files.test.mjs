#!/usr/bin/env node
// spec/installer-files.test.mjs : tools/installer-files.mjs(インストーラの全ファイルの表)を確かめる。実物のインストーラは使わない。
// NSIS は合成する(ヘッダは LZMA1 で圧縮する。テストの中の小さな符号化器で作る。ファイルの中身は無圧縮)。PE はダミーの物を作る。
// 一時ファイルはリポジトリの .tmp-spec-fi-* に作り、終わったら消す。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Installer } from '../app/scripts/lib/nsis.mjs';
import { Script } from '../app/scripts/lib/nsis-script.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/installer-files.mjs');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

let m;
try {
  m = await import(pathToFileURL(TOOL).href);
} catch (e) {
  console.log(`FAIL import: ${e.message}`);
  process.exit(1);
}

// ダミーの PE(32 ビットか 64 ビット)。import ディレクトリは RVA 0x1000、.idata の 1 節(raw 0x200 = RVA 0x1000)、名前は RVA 0x1100 から
function fakePe(dlls, { pe32 = false } = {}) {
  const b = Buffer.alloc(0x600);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x40, 0x3c);
  b.writeUInt32LE(0x4550, 0x40);
  b.writeUInt16LE(pe32 ? 0x14c : 0x8664, 0x44);
  b.writeUInt16LE(1, 0x46);
  const optSize = pe32 ? 224 : 240;
  b.writeUInt16LE(optSize, 0x54);
  const opt = 0x58;
  b.writeUInt16LE(pe32 ? 0x10b : 0x20b, opt);
  b.writeUInt32LE(0x200, opt + 60);
  b.writeUInt32LE(16, opt + (pe32 ? 92 : 108));
  const dirs = opt + (pe32 ? 96 : 112);
  b.writeUInt32LE(0x1000, dirs + 8);
  b.writeUInt32LE(0x100, dirs + 12);
  const s = opt + optSize;
  b.write('.idata', s, 'latin1');
  b.writeUInt32LE(0x100, s + 8);
  b.writeUInt32LE(0x1000, s + 12);
  b.writeUInt32LE(0x200, s + 16);
  b.writeUInt32LE(0x200, s + 20);
  dlls.forEach((name, i) => {
    b.writeUInt32LE(0x1100 + 0x40 * i, 0x200 + 20 * i + 12);
    b.writeUInt32LE(0x1200, 0x200 + 20 * i + 16);
    b.write(`${name}\0`, 0x300 + 0x40 * i, 'latin1');
  });
  return b;
}

// テスト用の符号化器: LZMA1 のリテラルだけ(lc=3 lp=0 pb=2)。終端マーカーは付けない(復号は長さを指定して読む)
function lzmaLiterals(data) {
  const isMatch = new Uint16Array(192).fill(1024);
  const lit = new Uint16Array(0x300 << 3).fill(1024);
  const out = [];
  let low = 0, range = 0xffffffff, cache = 0, cacheSize = 1;
  const shiftLow = () => {
    if (low < 0xff000000 || low >= 0x100000000) {
      const carry = low >= 0x100000000 ? 1 : 0;
      let temp = cache;
      do {
        out.push((temp + carry) & 0xff);
        temp = 0xff;
      } while (--cacheSize !== 0);
      cache = Math.floor(low / 0x1000000) & 0xff;
    }
    cacheSize++;
    low = (low % 0x1000000) * 256;
  };
  const bit = (probs, i, b) => {
    const p = probs[i];
    const bound = (range >>> 11) * p;
    if (b === 0) {
      range = bound;
      probs[i] = p + ((2048 - p) >>> 5);
    } else {
      low += bound;
      range -= bound;
      probs[i] = p - (p >>> 5);
    }
    while (range < 0x1000000) {
      range *= 256;
      shiftLow();
    }
  };
  let prev = 0;
  data.forEach((byte, pos) => {
    bit(isMatch, pos & 3, 0);
    const base = 0x300 * (prev >> 5);
    let sym = 1;
    for (let k = 7; k >= 0; k--) {
      const b = (byte >> k) & 1;
      bit(lit, base + sym, b);
      sym = (sym << 1) | b;
    }
    prev = byte;
  });
  for (let i = 0; i < 5; i++) shiftLow();
  return Buffer.from(out);
}

const PROPS = Buffer.from([0x5d, 0, 0, 1, 0]);
const MAGIC = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from('NullsoftInst')]);

const NSIS_TOKENS = new Map([
  ...Array.from({ length: 10 }, (_, i) => [`$${i}`, i]),
  ...Array.from({ length: 10 }, (_, i) => [`$R${i}`, 10 + i]),
  ['$INSTDIR', 21],
  ['$OUTDIR', 22],
  ['$TEMP', 25],
  ['$PLUGINSDIR', 26],
  ['$_OUTDIR', 31],
]);
const NSIS_TOKEN_RE = /(\$(?:INSTDIR|_?OUTDIR|TEMP|PLUGINSDIR|R[0-9]|[0-9])(?![0-9A-Za-z_]))/g;

// 合成の NSIS: files を Section 0 に並べ、任意で extraSections (Section 1..) や rawOps (Section 0 末尾の任意命令) を追加する。
function nsisInstaller(files, { extraSections = [], extraRawOps = [], outsideOps = [], outsideFiles = [] } = {}) {
  const units = [0];
  const str = (s) => {
    const at = units.length;
    for (const part of s.split(NSIS_TOKEN_RE)) {
      if (NSIS_TOKENS.has(part)) units.push(3, NSIS_TOKENS.get(part));
      else for (const ch of part) units.push(ch.charCodeAt(0));
    }
    units.push(0);
    return at;
  };
  const entries = [];
  const streams = [];
  let streamOff = 0;
  const pushFile = (f) => {
    const outPath = f.outPath !== undefined ? f.outPath : f.dir === '' ? '$INSTDIR' : `$INSTDIR\\${f.dir}`;
    if (!f.noOutPath) entries.push([11, str(outPath), 1, 0, 0, 0, 0]);
    if (f.assignVar) entries.push([27, f.assignVar[0], str(f.assignVar[1]), 0, 0, 0, 0]);
    if (f.betweenOps) for (const op of f.betweenOps) entries.push(typeof op === 'function' ? op(str) : op);
    entries.push([20, 1, str(f.name), streamOff, 0, 0, 0]);
    const w = Buffer.alloc(4);
    w.writeUInt32LE(f.data.length, 0);
    streams.push(Buffer.concat([w, f.data]));
    streamOff += 4 + f.data.length;
  };
  for (const f of files) pushFile(f);
  for (const fn of extraRawOps) entries.push(fn(str));
  const secDefs = [{ code: 0, size: entries.length }];
  for (const secFiles of extraSections) {
    const start = entries.length;
    for (const f of secFiles) pushFile(f);
    secDefs.push({ code: start, size: entries.length - start });
  }
  for (const fn of outsideOps) entries.push(fn(str));
  for (const f of outsideFiles) pushFile(f);
  const N = entries.length, secOff = 68, entOff = secOff + 32 * secDefs.length, strOff = entOff + 28 * N;
  const strEnd = strOff + units.length * 2;
  const hdr = Buffer.alloc(strEnd);
  const blocks = [[0, 0], [secOff, secDefs.length], [entOff, N], [strOff, units.length], [strEnd, 0], [strEnd, 0], [strEnd, 0], [strEnd, 0]];
  blocks.forEach(([o, n], i) => {
    hdr.writeUInt32LE(o, 4 + 8 * i);
    hdr.writeUInt32LE(n, 8 + 8 * i);
  });
  secDefs.forEach((s, i) => {
    hdr.writeInt32LE(s.code, secOff + 32 * i + 12);
    hdr.writeInt32LE(s.size, secOff + 32 * i + 16);
  });
  entries.forEach((e, i) => e.forEach((v, k) => hdr.writeInt32LE(v, entOff + 28 * i + 4 * k)));
  units.forEach((u, i) => hdr.writeUInt16LE(u, strOff + 2 * i));
  const comp = lzmaLiterals(hdr);
  const fh = Buffer.alloc(28);
  MAGIC.copy(fh, 4);
  fh.writeUInt32LE(hdr.length, 20);
  const word = Buffer.alloc(4);
  word.writeUInt32LE((0x80000000 | (5 + comp.length)) >>> 0, 0);
  return Buffer.concat([Buffer.alloc(64, 0x4d), fh, word, PROPS, comp, ...streams]);
}

const FILES = [
  { dir: 'Plugins\\Fruity\\Effects', name: 'Fruity Balance_x64.dll', data: fakePe(['KERNEL32.dll', 'OpenGL32.dll']) },
  { dir: 'Plugins\\Fruity\\Generators', name: 'Foo.dll', data: fakePe(['kernel32.dll'], { pe32: true }) },
  { dir: 'Plugins\\Fruity\\Effects', name: 'Dup.dll', data: Buffer.from('old') },
  { dir: 'Plugins\\Fruity\\Effects', name: 'DUP.dll', data: fakePe(['user32.dll']) },
  { dir: 'Shared\\Artwork\\Fonts', name: 'a.ilfont', data: Buffer.from('font data') },
  { dir: 'Data\\Templates', name: 't.flp', data: Buffer.from('template') },
  { dir: 'Data\\Patches', name: '$100 Bill.wav', data: Buffer.from('wav data') },
  { dir: 'System\\Tools', name: 'mod.pyd', data: fakePe(['python312.dll']) },
  { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
  { dir: '', name: '$0', assignVar: [0, '$TEMP\\bootstrap.exe'], data: Buffer.from('temp bootstrap') },
  { dir: 'Data\\Resolved', name: '$0', assignVar: [0, 'resolved.bin'], data: Buffer.from('resolved payload') },
  { dir: '', name: '$R0', assignVar: [10, '$INSTDIR\\Help\\guide.txt'], data: Buffer.from('help text') },
  { dir: '', name: '$PLUGINSDIR\\tmp.dll', data: fakePe(['gdi32.dll']) },
];

// 1. 符号化器と復号の往復(テストのツールが正しいこと)
{
  const probe = Buffer.from('LZMA round trip, with some repeated text. '.repeat(20) + '\x00\xff');
  const { lzmaDecode } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/lzma1.mjs')).href);
  ok('符号化器: リテラルだけの LZMA1 を、既存の復号が元に戻す', Buffer.compare(lzmaDecode(PROPS, lzmaLiterals(probe), probe.length), probe) === 0, true);
}

// 2. ダミーの PE の import(32 ビットと 64 ビット)と、PE でない物
ok('peImports: 64 ビットの PE の import を、小文字で、順に取る', m.peImports(fakePe(['KERNEL32.dll', 'OpenGL32.dll'])), ['kernel32.dll', 'opengl32.dll']);
ok('peImports: 32 ビットの PE も取る', m.peImports(fakePe(['User32.dll'], { pe32: true })), ['user32.dll']);
ok('peImports: PE でない物は空', m.peImports(Buffer.from('plain text, not a PE image, long enough to pass the length check')), []);
ok('kindOf: 拡張子で dll・exe・other(大文字の拡張子も dll)', ['X.DLL', 'a.exe', 'b.flp'].map(m.kindOf), ['dll', 'exe', 'other']);
ok('L-103/L-108: 旧 hashed / 未使用 installTreeEntries は公開しない', [m.hashed, m.installTreeEntries], [undefined, undefined]);
{
  const rejected = (g) => {
    try { m.assertSafeGuest(g, 'test'); return false; } catch { return true; }
  };
  ok('assertSafeGuest: 危険なパスや未解決 NSIS 変数トークンを拒否し通常ファイル名を許可する', [
    rejected(''), rejected('a\tb'), rejected('a\\..\\b'), rejected('C:x.dll'), rejected('$0'), rejected('Sub\\$R0'), rejected('foo_$0.dll'), rejected('$v42\\x'), rejected('$100 Bill.wav'),
  ], [true, true, true, true, true, true, true, true, false]);
}

// 3. 合成の NSIS を、表のツールで読む(CLI)および --from-dir との往復
const T = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-'));
try {
  const inst = path.join(T, 'installer.exe');
  const out = path.join(T, 'out', 'installer-files.tsv');
  fs.writeFileSync(inst, nsisInstaller(FILES));
  const run = spawnSync(process.execPath, [TOOL, inst, out], { encoding: 'utf8' });
  ok('CLI: 合成のインストーラから表を書き、終了コード 0', run.status, 0);
  const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  const lines = text.split('\n').filter((l) => l !== '');
  ok('表: 1 行目は方針の注釈(# で始まる)、2 行目は見出し', [lines[0].startsWith('#'), lines[1]], [true, 'guest\tbytes\tsha256\tkind\timports']);
  const rows = lines.slice(2).map((l) => l.split('\t'));
  ok('表: 表に出るのは、$PLUGINSDIR と $TEMP 宛 $0 を除く 10 件', rows.length, 10);
  const want = [
    ['Data\\Patches\\$100 Bill.wav', String(FILES[6].data.length), sha256(FILES[6].data), 'other', ''],
    ['Data\\Resolved\\resolved.bin', String(FILES[10].data.length), sha256(FILES[10].data), 'other', ''],
    ['Data\\Templates\\t.flp', String(FILES[5].data.length), sha256(FILES[5].data), 'other', ''],
    ['Help\\guide.txt', String(FILES[11].data.length), sha256(FILES[11].data), 'other', ''],
    ['Plugins\\Fruity\\Effects\\DUP.dll', String(FILES[3].data.length), sha256(FILES[3].data), 'dll', 'user32.dll'],
    ['Plugins\\Fruity\\Effects\\Fruity Balance_x64.dll', String(FILES[0].data.length), sha256(FILES[0].data), 'dll', 'kernel32.dll;opengl32.dll'],
    ['Plugins\\Fruity\\Generators\\Foo.dll', String(FILES[1].data.length), sha256(FILES[1].data), 'dll', 'kernel32.dll'],
    ['Program.exe', String(FILES[8].data.length), sha256(FILES[8].data), 'exe', 'msvcrt.dll'],
    ['Shared\\Artwork\\Fonts\\a.ilfont', String(FILES[4].data.length), sha256(FILES[4].data), 'other', ''],
    ['System\\Tools\\mod.pyd', String(FILES[7].data.length), sha256(FILES[7].data), 'other', 'python312.dll'],
  ];
  ok('表: 全行ハッシュ計算・.pyd インポート取得・レジスタ解決・小文字順・接頭辞除去', rows, want);
  ok('表: 会社名を含むパスも、ドライブ名も、インストール先の接頭辞も出ない', [/[A-Za-z]:\\/.test(text), /(^|\n)install\\/.test(text), /Image-Line|Program Files/.test(text)], [false, false, false]);

  // 未解決の $0 は fail-closed で落ち、出力ファイルを作らない
  const badInst = path.join(T, 'unresolved.exe');
  const badOut = path.join(T, 'unresolved.tsv');
  fs.writeFileSync(badInst, nsisInstaller([{ dir: '', name: '$0', data: Buffer.from('bad') }]));
  const badUnresolved = spawnSync(process.execPath, [TOOL, badInst, badOut], { encoding: 'utf8' });
  ok('CLI: 未解決の $0 は fail-closed で非 0 終了し出力を作らない', [badUnresolved.status !== 0, fs.existsSync(badOut)], [true, false]);

  // --from-dir: tools/installer-extract.mjs --all の出力から直接モードと 1 バイト違いなく復元する
  const extDir = path.join(T, 'extracted');
  const extRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/installer-extract.mjs'), inst, extDir, '--all'], { encoding: 'utf8' });
  ok('CLI --from-dir 前提: installer-extract --all が終了コード 0', extRun.status, 0);
  const fromDirOut = path.join(T, 'from-dir.tsv');
  const fromDirRun = spawnSync(process.execPath, [TOOL, '--from-dir', extDir, fromDirOut], { encoding: 'utf8' });
  ok('CLI --from-dir: 終了コード 0 で直接実行と完全に同一の TSV を書く', [fromDirRun.status, fs.readFileSync(fromDirOut, 'utf8') === text], [0, true]);

  // --from-dir と分類表: RESIDUALS.tsv の全件が分類されていれば 0 で表を書き、1 件でも欠ければ非 0 で表を作らない
  const residualRows = m.readResidualsTsv(path.join(extDir, 'RESIDUALS.tsv'));
  const classTable = (rs) =>
    ['# comment', 'entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\tclass\tguest\tevidence', ...rs.map((r) => [r.entry, r.location, r.reason, r.target, r.offset, r.bytes, r.sha256, 'installer-only', '', 'evidence'].join('\t'))].join('\n') + '\n';
  const classesOk = path.join(T, 'from-dir-classes.tsv');
  fs.writeFileSync(classesOk, classTable(residualRows));
  const fromDirClassed = path.join(T, 'from-dir-classed.tsv');
  const classedRun = spawnSync(process.execPath, [TOOL, '--from-dir', extDir, fromDirClassed, classesOk], { encoding: 'utf8' });
  ok('CLI --from-dir 分類表: 全残余が分類されていれば終了コード 0 で、残余の分類を報告する', [classedRun.status, fs.existsSync(fromDirClassed), classedRun.stdout.includes('残余の分類')], [0, true, true]);
  const classesMissing = path.join(T, 'from-dir-classes-missing.tsv');
  fs.writeFileSync(classesMissing, classTable(residualRows.slice(1)));
  const fromDirMissing = path.join(T, 'from-dir-missing.tsv');
  const missingRun = spawnSync(process.execPath, [TOOL, '--from-dir', extDir, fromDirMissing, classesMissing], { encoding: 'utf8' });
  ok('CLI --from-dir 分類表: 分類の無い残余が 1 件でもあれば非 0 で終わり、表を作らない', [missingRun.status !== 0, fs.existsSync(fromDirMissing)], [true, false]);

  // --from-dir の fail-closed 検証（MANIFEST 欠落・余分ファイル・欠落ファイル・sha256 不一致・symlink）
  const expectFromDirFail = (label, dirPath) => {
    const target = path.join(T, `${label}.tsv`);
    const r = spawnSync(process.execPath, [TOOL, '--from-dir', dirPath, target], { encoding: 'utf8' });
    ok(`CLI --from-dir (${label}): 非 0 終了し出力を書かない`, [r.status !== 0, fs.existsSync(target)], [true, false]);
  };
  const noManifestDir = path.join(T, 'no-manifest');
  fs.mkdirSync(noManifestDir);
  expectFromDirFail('MANIFEST 欠落', noManifestDir);

  const strayDir = path.join(T, 'stray');
  fs.cpSync(extDir, strayDir, { recursive: true });
  fs.writeFileSync(path.join(strayDir, 'extra.bin'), 'stray');
  expectFromDirFail('余分ファイル', strayDir);

  const missingFileDir = path.join(T, 'missing-file');
  fs.cpSync(extDir, missingFileDir, { recursive: true });
  fs.rmSync(path.join(missingFileDir, 'Program.exe'));
  expectFromDirFail('欠落ファイル', missingFileDir);

  const corruptDir = path.join(T, 'corrupt');
  fs.cpSync(extDir, corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'Help/guide.txt'), 'HELP TEXT');
  expectFromDirFail('sha256 不一致', corruptDir);

  const symDir = path.join(T, 'symlink');
  fs.cpSync(extDir, symDir, { recursive: true });
  fs.rmSync(path.join(symDir, 'Help/guide.txt'));
  fs.symlinkSync(path.join(extDir, 'Help/guide.txt'), path.join(symDir, 'Help/guide.txt'));
  expectFromDirFail('symlink 混入', symDir);

  const symManifestDir = path.join(T, 'symlink-manifest');
  fs.cpSync(extDir, symManifestDir, { recursive: true });
  fs.rmSync(path.join(symManifestDir, 'MANIFEST.tsv'));
  fs.symlinkSync(path.join(extDir, 'MANIFEST.tsv'), path.join(symManifestDir, 'MANIFEST.tsv'));
  expectFromDirFail('MANIFEST symlink', symManifestDir);

  const symResidualsDir = path.join(T, 'symlink-residuals');
  fs.cpSync(extDir, symResidualsDir, { recursive: true });
  fs.rmSync(path.join(symResidualsDir, 'RESIDUALS.tsv'));
  fs.symlinkSync(path.join(extDir, 'RESIDUALS.tsv'), path.join(symResidualsDir, 'RESIDUALS.tsv'));
  expectFromDirFail('RESIDUALS symlink', symResidualsDir);

  // collectResidualExtracts & formatOpcodeHistogram: 既知 3 命令(11/20/27)のみを使い未展開 OP_EXTRACTFILE 全件を bytes/sha256 付きで機械列挙し、全命令の生 opcode ヒストグラムを返す
  const resInstPath = path.join(T, 'residuals.exe');
  fs.writeFileSync(
    resInstPath,
    nsisInstaller(
      [
        { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
        { dir: '', name: '$0', assignVar: [0, '$TEMP\\bootstrap.exe'], data: Buffer.from('tmp') },
        { dir: '', name: '$PLUGINSDIR\\helper.dll', data: Buffer.from('hlp') },
        { outPath: 'C:\\Users\\Public\\Shared', name: 'shared.dat', data: Buffer.from('sh') },
      ],
      {
        extraRawOps: [() => [99, 0, 0, 0, 0, 0, 0]],
        extraSections: [
          [
            { outPath: 'C:\\Program Files\\Image-Line\\ASIO', name: 'C:\\Program Files\\Image-Line\\ASIO\\asio.dll', data: Buffer.from('asio') },
            { dir: '', name: '$0', assignVar: [0, '$TEMP\\sec1.exe'], data: Buffer.from('sec1') },
          ],
        ],
        outsideOps: [() => [99, 0, 0, 0, 0, 0, 0]],
      },
    ),
  );
  const { Installer, streamFile } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
  const { Script } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
  const resInst = new Installer(resInstPath);
  try {
    const sc = new Script(resInst);
    const { includedEntryNums } = m.inspectInstallTree(sc, 'install');
    const residuals = m.collectResidualExtracts(sc, includedEntryNums, (off) => streamFile(resInst, sc.info.dataStart, off));
    ok(
      'collectResidualExtracts: すべての未展開 OP_EXTRACTFILE を分類・bytes・sha256 付きで機械列挙する(セクション 1 以上の $0 -> $TEMP も同じ分類)',
      residuals.map((r) => [r.location, r.reason, r.bytes, r.sha256]),
      [
        ['section:0', 'temp-or-pluginsdir', '3', sha256(Buffer.from('tmp'))],
        ['section:0', 'temp-or-pluginsdir', '3', sha256(Buffer.from('hlp'))],
        ['section:0', 'non-instdir', '2', sha256(Buffer.from('sh'))],
        ['section:1', 'non-instdir', '4', sha256(Buffer.from('asio'))],
        ['section:1', 'temp-or-pluginsdir', '4', sha256(Buffer.from('sec1'))],
      ],
    );
    const rText = m.residualsTsv(residuals);
    ok('residualsTsv: 7 列見出しで会社名や Program Files を伏せている', [rText.split('\n')[0], /Image-Line|Program Files/.test(rText)], ['entry\tlocation\treason\ttarget\toffset\tbytes\tsha256', false]);
    ok('residualsTsv: 解決済みの $TEMP 宛先(セクション 0 と 1 の両方)と非 section0 対象を記録する', [
      rText.includes('section:0\ttemp-or-pluginsdir\t$TEMP\\bootstrap.exe\t'),
      rText.includes('section:1\ttemp-or-pluginsdir\t$TEMP\\sec1.exe\t'),
      rText.includes('<progfiles>\\<vendor>\\ASIO\\asio.dll'),
    ], [true, true, true]);
    ok('formatOpcodeHistogram: 全スクリプト命令の生 opcode 番号ヒストグラムを返す', m.formatOpcodeHistogram(sc), '11:6,20:6,27:2,99:2');
    ok('assertExtractsAccounted: 展開 1 件と残余 5 件で、OP_EXTRACTFILE の全 6 件に一致する', m.assertExtractsAccounted(sc, includedEntryNums, residuals), { total: 6, placed: 1, residual: 5 });
    ok('assertExtractsAccounted: 件数が一致しても entry の重複を拒否する', (() => {
      try {
        m.assertExtractsAccounted(sc, includedEntryNums, [residuals[1], ...residuals.slice(1)]);
        return false;
      } catch (e) {
        return e.message.includes('重複した entry');
      }
    })(), true);
    const unaccounted = (() => {
      try {
        m.assertExtractsAccounted(sc, includedEntryNums, residuals.slice(1));
        return 'accepted';
      } catch (e) {
        return e.message.includes('OP_EXTRACTFILE の内訳が合わない') ? 'threw' : e.message;
      }
    })();
    ok('assertExtractsAccounted: 残余が 1 件欠ければ落ちる(fail-closed)', unaccounted, 'threw');
    const notExtract = (() => {
      try {
        m.assertExtractsAccounted(sc, new Set([...includedEntryNums, 0]), residuals);
        return 'accepted';
      } catch (e) {
        return e.message.includes('EXTRACTFILE でない entry 0') ? 'threw' : e.message;
      }
    })();
    ok('assertExtractsAccounted: 展開の中に EXTRACTFILE でない命令があれば落ちる', notExtract, 'threw');
  } finally {
    resInst.close();
  }

  const cli = spawnSync(process.execPath, [TOOL], { encoding: 'utf8' });
  ok('CLI: 引数が無ければ使い方を出し、終了コード 64', cli.status, 64);
  const badFromDirArgs = spawnSync(process.execPath, [TOOL, '--from-dir', extDir], { encoding: 'utf8' });
  ok('CLI --from-dir: 出力パスが無ければ終了コード 64', badFromDirArgs.status, 64);
  const bad = spawnSync(process.execPath, [TOOL, path.join(T, 'missing.exe'), out], { encoding: 'utf8' });
  ok('CLI: インストーラが無ければ 0 以外で終わる', bad.status !== 0, true);
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

// 4. 登録変数($0 等)の解決: 代入は抽出と同じセクションの中で最も近い物を採る(距離の上限は無い)。間の命令が代入でなければ書き得るとして打ち切り、未解決は落ちる
{
  const R = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-reg-'));
  let seq = 0;
  // 合成のインストーラを表のツールで読む。guests は書けた表の guest の列(書けなければ null)
  const readGuests = (files, opts) => {
    const id = seq++;
    const inst = path.join(R, `case-${id}.exe`);
    const out = path.join(R, `case-${id}.tsv`);
    fs.writeFileSync(inst, nsisInstaller(files, opts));
    const run = spawnSync(process.execPath, [TOOL, inst, out], { encoding: 'utf8' });
    const guests = fs.existsSync(out)
      ? fs.readFileSync(out, 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#')).slice(1).map((l) => l.split('\t')[0])
      : null;
    return { failed: run.status !== 0, guests };
  };
  const unrelated = (str) => [27, 1, str('unrelated'), 0, 0, 0, 0];
  const overwrite = (str) => [27, 0, str('second.bin'), 0, 0, 0, 0];
  try {
    const far = readGuests([{ dir: 'Data\\Far', name: '$0', assignVar: [0, 'far.bin'], betweenOps: Array.from({ length: 5 }, () => unrelated), data: Buffer.from('far') }]);
    ok('(a) 代入と抽出の間に、別の登録変数への代入を 5 個挟んでも、代入の値で解決する', far, { failed: false, guests: ['Data\\Far\\far.bin'] });

    const over = readGuests([{ dir: 'Data\\Over', name: '$0', assignVar: [0, 'first.bin'], betweenOps: [overwrite], data: Buffer.from('over') }]);
    ok('(b) 後の代入が前の代入を上書きする(近い方の値で解決する)', over, { failed: false, guests: ['Data\\Over\\second.bin'] });

    const unknownWriter = readGuests([{ dir: 'Data\\Blocked', name: '$0', assignVar: [0, 'blocked.bin'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('blocked') }]);
    ok('(c) 代入と抽出の間に、同じ変数を書き得る命令(番号 99)があれば、未解決で非 0 終了し出力を作らない', unknownWriter, { failed: true, guests: null });

    const createDirBetween = readGuests([{ dir: 'Data\\Blocked', name: '$0', assignVar: [0, 'blocked.bin'], betweenOps: [[11, 0, 0, 0, 0, 0, 0]], data: Buffer.from('blocked') }]);
    ok('(c) OP_CREATEDIR(11) も、OP_ASSIGNVAR 以外として書き得る命令に数えて打ち切る', createDirBetween, { failed: true, guests: null });

    const secOne = readGuests([{ dir: '', name: 'Root.bin', data: Buffer.from('root') }], {
      extraSections: [
        [
          { dir: 'Sec1', name: '$0', assignVar: [0, 'sec1.bin'], data: Buffer.from('s1') },
          { dir: 'Sec1', name: 'plain.dat', data: Buffer.from('p') },
          { dir: '', name: '$PLUGINSDIR\\skip.dll', data: Buffer.from('skip') },
          { outPath: 'D:\\Elsewhere\\Out', name: 'outside.dat', data: Buffer.from('out') },
        ],
      ],
    });
    ok('(d) 非 Section 0: セクション 1 の抽出命令も宛先を導出する(同じ規則。$INSTDIR 外と $PLUGINSDIR は含めない)', secOne, {
      failed: false,
      guests: ['Root.bin', 'Sec1\\plain.dat', 'Sec1\\sec1.bin'],
    });

    // セクション 0 の末尾の代入と、セクション 1 の先頭の抽出($0 宛。SetOutPath 無し)。境界を越えれば 'a.bin' に解決してしまう
    const crossSection = readGuests([{ dir: '', name: 'Root.bin', data: Buffer.from('root') }], {
      extraRawOps: [(str) => [27, 0, str('a.bin'), 0, 0, 0, 0]],
      extraSections: [[{ dir: '', name: '$0', noOutPath: true, data: Buffer.from('b') }]],
    });
    ok('(e) 代入は抽出と同じセクションの中だけを見る(セクション 0 末尾の代入は、セクション 1 先頭の $0 を解決しない)', crossSection, { failed: true, guests: null });

    const outsideOutDir = readGuests([{ outPath: 'D:\\Elsewhere\\Out', name: '$0', assignVar: [0, '$INSTDIR\\Help\\guide2.txt'], data: Buffer.from('g2') }]);
    ok('(f) 出力先が $INSTDIR の外でも、$INSTDIR 配下を指す代入は解決して表に出す(解決後に判定する)', outsideOutDir, { failed: false, guests: ['Help\\guide2.txt'] });

    const outsideTemp = readGuests([{ outPath: 'D:\\Elsewhere\\Out', name: '$0', assignVar: [0, '$TEMP\\x.exe'], data: Buffer.from('t') }]);
    ok('(f) 出力先が $INSTDIR の外で、代入が $TEMP を指せば、表には出さない(RESIDUALS.tsv へ回る)', outsideTemp, { failed: false, guests: [] });

    const outsideRelative = readGuests([{ outPath: 'D:\\Elsewhere\\Out', name: '$0', assignVar: [0, 'rel.bin'], data: Buffer.from('r') }]);
    ok('(f) 出力先が $INSTDIR の外で、代入が相対名なら、出力先の下になり $INSTDIR 配下には出さない', outsideRelative, { failed: false, guests: [] });

    // Section 0 の外(関数)。SetOutPath と代入は、抽出の直前 OUTSIDE_WINDOW 命令の中に無ければ信用しない
    const root = { dir: '', name: 'Root.bin', data: Buffer.from('root') };
    const outsideRel = readGuests([root], { outsideFiles: [{ dir: 'Data\\Patches\\Packs', name: 'SYM_STR_C_2.wav', data: Buffer.from('s') }] });
    ok('(g) 関数(Section 0 の外): 直前の SetOutPath の下の相対名を、宛先として導出する', outsideRel, { failed: false, guests: ['Data\\Patches\\Packs\\SYM_STR_C_2.wav', 'Root.bin'].sort() });

    const outsideReg = readGuests([root], { outsideFiles: [{ dir: 'Data\\Resolved', name: '$0', assignVar: [0, 'res.bin'], data: Buffer.from('r') }] });
    ok('(h) 関数: 窓の中の代入で登録変数を解決し、SetOutPath の下に置く', outsideReg, { failed: false, guests: ['Data\\Resolved\\res.bin', 'Root.bin'].sort() });

    const outsideAbs = readGuests([root], { outsideFiles: [{ noOutPath: true, assignVar: [0, '$INSTDIR\\Help\\g3.txt'], name: '$0', data: Buffer.from('g3') }] });
    ok('(h) 関数: SetOutPath が無くても、代入が $INSTDIR 配下の絶対名なら表に出す', outsideAbs, { failed: false, guests: ['Help\\g3.txt', 'Root.bin'].sort() });

    const outsideUnset = readGuests([root], { outsideFiles: [{ dir: 'Data\\X', name: '$0', data: Buffer.from('x') }] });
    ok('(i) 関数: 値が無い登録変数は未解決として残す(落とさず、表にも出さない)', outsideUnset, { failed: false, guests: ['Root.bin'] });

    const { OUTSIDE_WINDOW } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const outsideFar = readGuests([root], { outsideFiles: [{ dir: 'Data\\Far', name: 'far.bin', betweenOps: Array.from({ length: OUTSIDE_WINDOW + 1 }, () => unrelated), data: Buffer.from('f') }] });
    ok('(j) 関数: SetOutPath が窓より遠ければ信用せず、表に出さない', outsideFar, { failed: false, guests: ['Root.bin'] });

    // 生の $INSTDIR 名(登録変数を経ない)は絶対パス。接頭辞(install)へ置換した後の名前は ':' を持たないので、判定は置換前の名前で行う
    const rawInSection = readGuests([{ dir: 'Sec2', name: '$INSTDIR\\Help\\raw.txt', data: Buffer.from('raw') }]);
    ok('(k) 生の $INSTDIR 名は SetOutPath の下に二重に付かず、$INSTDIR 配下の相対パスになる(セクション内)', rawInSection, { failed: false, guests: ['Help\\raw.txt'] });
    const rawOutside = readGuests([root], { outsideFiles: [{ dir: 'Data\\Patches\\Packs', name: '$INSTDIR\\Help\\raw2.txt', data: Buffer.from('r2') }] });
    ok('(k) 生の $INSTDIR 名は SetOutPath の下に二重に付かず、$INSTDIR 配下の相対パスになる(関数)', rawOutside, { failed: false, guests: ['Help\\raw2.txt', 'Root.bin'].sort() });

    // 関数は直前の節の末尾の SetOutPath を引き継がない。関数に自分の SetOutPath が無ければ、宛先は決まらないので表に出さない
    const fnNoOutDir = readGuests([{ dir: 'Sec0Out', name: 'Root2.bin', data: Buffer.from('root2') }], {
      outsideFiles: [{ noOutPath: true, name: 'fn.bin', data: Buffer.from('fn') }],
    });
    ok('(l) 関数: 直前の節の末尾の SetOutPath を引き継がず、自分の SetOutPath が無ければ表に出さない', fnNoOutDir, { failed: false, guests: ['Sec0Out\\Root2.bin'] });

    // 関数の終わり(EW_RET = 1)をまたぐ SetOutPath は信用しない。対照: 同じ関数の中では、後の相対名がその下に置かれる
    const ret = [1, 0, 0, 0, 0, 0, 0];
    const fnBoundary = readGuests([root], {
      outsideFiles: [
        { dir: 'Data\\Same', name: 'c.bin', data: Buffer.from('c') },
        { noOutPath: true, name: 'd.bin', data: Buffer.from('d') },
        { noOutPath: true, name: 'e.bin', betweenOps: [ret], data: Buffer.from('e') },
      ],
    });
    ok('(m) 関数: 同じ関数の SetOutPath は後の相対名の宛先になり、EW_RET をまたいだ先の相対名は表に出さない', fnBoundary, {
      failed: false,
      guests: ['Data\\Same\\c.bin', 'Data\\Same\\d.bin', 'Root.bin'],
    });

    const fnRegBoundary = readGuests([root], {
      outsideFiles: [
        { dir: 'Data\\RegFn', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('a') },
        { noOutPath: true, name: '$0', betweenOps: [ret], data: Buffer.from('b') },
      ],
    });
    ok('(m) 関数: EW_RET をまたいで、前の関数の登録変数の代入を使わない', fnRegBoundary, { failed: false, guests: ['Data\\RegFn\\a.bin', 'Root.bin'] });

    const savedOutdir = readGuests([root], {
      outsideOps: [
        (str) => [27, 10, str('$INSTDIR\\Data'), 0, 0, 0, 0],
        (str) => [11, str('$R0'), 1, 0, 0, 0, 0],
        (str) => [27, 31, str('$OUTDIR'), 0, 0, 0, 0],
        (str) => [11, str('$TEMP'), 1, 0, 0, 0, 0],
        (str) => [11, str('$_OUTDIR\\Samples'), 1, 0, 0, 0, 0],
      ],
      outsideFiles: [{ noOutPath: true, name: 'tone.wav', betweenOps: Array.from({ length: 24 }, () => [10, 0, 0, 0, 0, 0, 0]), data: Buffer.from('sample') }],
    });
    ok('(n) 関数: 代入時の $OUTDIR と $R0 を解決し、16 命令より先でも配置する', savedOutdir, { failed: false, guests: ['Data\\Samples\\tone.wav', 'Root.bin'] });

    const registryInst = path.join(R, 'registry.exe');
    fs.writeFileSync(registryInst, nsisInstaller([root], {
      outsideOps: [
        (str) => [54, 0, -2147483647, str('Software\\Example\\Paths'), str('Shared Data'), 0, 0],
        (str) => [28, str('$0'), 0, 0, 0, 0, 0],
        (str) => [11, str('$0'), 1, 0, 0, 0, 0],
        (str) => [27, 31, str('$OUTDIR'), 0, 0, 0, 0],
        (str) => [11, str('$_OUTDIR\\DirectWave\\Orchestral'), 1, 0, 0, 0, 0],
      ],
      outsideFiles: [
        { noOutPath: true, name: 'patch.dwp', data: Buffer.from('patch') },
        { noOutPath: true, name: '$0', assignVar: [0, '$TEMP\\notice.bmp'], data: Buffer.from('notice') },
        { outPath: '\u0002\u2e05\\Shared', name: 'shell.bin', data: Buffer.from('shell') },
      ],
    }));
    const registrySource = new Installer(registryInst);
    try {
      const script = new Script(registrySource);
      const { entries, includedEntryNums } = m.inspectInstallTree(script);
      const residuals = m.collectResidualExtracts(script, includedEntryNums);
      ok('(o) 関数: レジストリ・一時領域・シェルフォルダーは $INSTDIR に置かず、残余の宛先には $0 を残さない', [entries.map(([guest]) => guest), residuals.map((r) => [r.reason, r.target])], [
        ['Root.bin'],
        [['outside-section', '$REG(HKCU\\Software\\Example\\Paths:Shared Data)\\DirectWave\\Orchestral\\patch.dwp'], ['temp-or-pluginsdir', '$TEMP\\notice.bmp'], ['outside-section', '$DOCUMENTS\\Shared\\shell.bin']],
      ]);
    } finally {
      registrySource.close();
    }
  } finally {
    fs.rmSync(R, { recursive: true, force: true });
  }
}

// 5. buildInventory(依存の注入): 全行を読み、同じ guest は後の物、入力の順に依らない
{
  const bufs = new Map([[1, fakePe(['KERNEL32.dll', 'OpenGL32.dll'])], [2, Buffer.from('dup-old')], [3, Buffer.from('dup-new')], [4, Buffer.from('font')], [5, Buffer.from('template')]]);
  const calls = [];
  const read = (off) => {
    calls.push(off);
    return bufs.get(off);
  };
  const entries = [
    ['Plugins\\Fruity\\Effects\\Fruity Balance_x64.dll', 1],
    ['Plugins\\Fruity\\Effects\\dup.dll', 2],
    ['Plugins\\Fruity\\Effects\\DUP.dll', 3],
    ['Shared\\Artwork\\Fonts\\a.ilfont', 4],
    ['Data\\Templates\\t.flp', 5],
  ];
  const rows = m.buildInventory({ files: entries, read });
  ok('buildInventory: 勝った全行を読む(Shared の other もハッシュ計算する)', calls.sort(), [1, 3, 4, 5]);
  ok('buildInventory: Shared の other も bytes と sha256 を持つ', [rows[3].guest, rows[3].bytes, rows[3].sha256 === sha256(bufs.get(4))], ['Shared\\Artwork\\Fonts\\a.ilfont', String(bufs.get(4).length), true]);
  ok('buildInventory: 同じ guest は後の物(大きさと SHA-256 も)', [rows[1].guest, rows[1].bytes, rows[1].sha256 === sha256(bufs.get(3))], ['Plugins\\Fruity\\Effects\\DUP.dll', String(bufs.get(3).length), true]);
  const single = entries.filter(([, off]) => off !== 2);
  const again = m.buildInventory({ files: [...single].reverse(), read });
  ok('buildInventory: 重複の無い入力は、順を変えても同じ表になる', JSON.stringify(m.buildInventory({ files: single, read })) === JSON.stringify(again), true);
  ok('buildInventory: タブ・..・未解決変数を含む guest は受け付けない', ['a\tb', 'Data\\..\\x', '$0'].map((g) => {
    try { m.buildInventory({ files: [[g, 1]], read }); return 'accepted'; } catch { return 'threw'; }
  }), ['threw', 'threw', 'threw']);
  const text = m.tsv(rows);
  ok('tsv: 注釈・見出し・行。見出しは guest の列から始まる', [text.split('\n')[0].startsWith('#'), text.split('\n')[1], text.trimEnd().split('\n').length], [true, 'guest\tbytes\tsha256\tkind\timports', 2 + rows.length]);
  ok('tsv: 各行の列の数は 5(空の列も数える)', text.split('\n').slice(2, -1).map((l) => l.split('\t').length), rows.map(() => 5));
}

// 6. 残余の分類表(inputs/installer-residuals.tsv)との照合は fail-closed: 1 件でも欠ければ、宛先に未解決の NSIS トークンがあれば、落ちる
{
  const H = 'entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\tclass\tguest\tevidence';
  const sha = (s) => sha256(Buffer.from(s));
  const residuals = [
    { entry: 35, location: 'outside-section', reason: 'temp-or-pluginsdir', target: '$PLUGINSDIR\\System.dll', offset: '322351', bytes: '11776', sha256: sha('a') },
    { entry: 416, location: 'outside-section', reason: 'outside-section', target: 'SYM_STR_C_2.wav', offset: '678993', bytes: '329380', sha256: sha('b') },
    { entry: 58884, location: 'section:9', reason: 'temp-or-pluginsdir', target: '$TEMP\\x.exe', offset: '1', bytes: '3', sha256: sha('c') },
  ];
  const row = (r, cls, guest = '') => [String(r.entry), r.location, r.reason, r.target, r.offset, r.bytes, r.sha256, cls, guest, 'evidence'].join('\t');
  const table = (rows) => ['# comment', H, ...rows].join('\n') + '\n';
  const classOf = (text) => m.parseResidualClasses(text);
  const inventory = [{ guest: 'Data\\Patches\\Packs\\FL Mobile Samples\\Mellotron_02\\SYM_STR_C_2.wav', bytes: '329380', sha256: sha('b') }];
  const good = [row(residuals[0], 'installer-only'), row(residuals[1], 'placed-fl-payload', 'Data\\Patches\\Packs\\FL Mobile Samples\\Mellotron_02\\SYM_STR_C_2.wav'), row(residuals[2], 'installer-only')];
  const check = (rows, res = residuals, g = inventory) => {
    try {
      m.assertResidualsClassified(res, classOf(table(rows)), g);
      return 'ok';
    } catch (e) {
      return e.message;
    }
  };
  const tokenCase = (target) => {
    const res = [residuals[0], residuals[1], { ...residuals[2], target }];
    return check([row(res[0], 'installer-only'), row(res[1], 'placed-fl-payload', 'Data\\Patches\\Packs\\FL Mobile Samples\\Mellotron_02\\SYM_STR_C_2.wav'), row(res[2], 'installer-only')], res);
  };
  ok('分類表: 注釈を飛ばし、見出しの列名で行を読む', classOf(table(good))[1].class, 'placed-fl-payload');
  ok('分類表: 見出しが違えば落ちる', (() => { try { m.parseResidualClasses('x\ty\n'); return 'ok'; } catch { return 'threw'; } })(), 'threw');
  ok('分類表: 列の数が違えば落ちる', (() => { try { m.parseResidualClasses(`# c\n${H}\n1\t2\n`); return 'ok'; } catch { return 'threw'; } })(), 'threw');
  ok('照合: 全件が分類され、宛先と guest が導出と一致すれば、クラスごとの件数を返す', (() => {
    try {
      return m.assertResidualsClassified(residuals, classOf(table(good)), inventory);
    } catch (e) {
      return e.message;
    }
  })(), { 'installer-only': 2, 'placed-fl-payload': 1 });
  ok('照合: 分類が無い残余があれば落ちる', check(good.slice(1)).startsWith('installer-residuals: 分類が不完全'), true);
  ok('照合: 残余に無い分類行があれば落ちる', check([...good, row({ ...residuals[0], entry: 999 }, 'installer-only')]).includes('entry 999: 残余に無い分類行'), true);
  ok('照合: 未配置(unplaced-fl-payload)が 1 件でもあれば落ちる(完了条件は 0 件)', check([good[0], row(residuals[1], 'unplaced-fl-payload'), good[2]]).includes('未配置'), true);
  ok('照合: 導出した宛先に無い guest の placed-fl-payload は落ちる', check(good, residuals, []).includes('導出した宛先に無い guest'), true);
  ok('照合: placed-fl-payload の guest の bytes・sha256 が残余と違えば落ちる(宛先を payload と結び付ける)', check(good, residuals, [{ ...inventory[0], sha256: sha('z') }]).includes('bytes・sha256 が残余の抽出データと一致しない'), true);
  const treeRow = { guest: 'Plugins\\Tree.dll', bytes: residuals[0].bytes, sha256: residuals[0].sha256 };
  const treeRows = [row(residuals[0], 'in-tree', 'Plugins\\Tree.dll'), good[1], good[2]];
  ok('照合: in-tree は、表の guest がツリーに同じ bytes・sha256 で有れば通る', check(treeRows, residuals, [...inventory, treeRow]), 'ok');
  ok('照合: in-tree の guest がツリーに無ければ落ちる', check(treeRows, residuals, inventory).includes('ツリーに無い guest Plugins\\Tree.dll'), true);
  ok('照合: in-tree の guest のハッシュが残余と違えば落ちる', check(treeRows, residuals, [...inventory, { ...treeRow, sha256: sha('z') }]).includes('一致しない'), true);
  const pinned = [...m.INSTALLER_OR_OS_ONLY_SHA256][0];
  const osOnly = { ...residuals[0], target: 'registerAsioDriver.bat', sha256: pinned };
  ok('照合: installer-or-os-only は、固定 SHA-256 の残余なら通る', check([row(osOnly, 'installer-or-os-only'), good[1], good[2]], [osOnly, residuals[1], residuals[2]]), 'ok');
  ok('照合: installer-or-os-only でも固定 SHA-256 に無い残余は落ちる', check([row(residuals[0], 'installer-or-os-only'), good[1], good[2]]).includes('固定 SHA-256 に無い installer-or-os-only'), true);
  ok('照合: 未知の分類は落ちる', check([good[0], row(residuals[1], 'mystery', 'x'), good[2]]).includes('未知の分類 mystery'), true);
  ok('照合: 残余と分類表の sha256 が違えば落ちる', check([good[0], good[1], row({ ...residuals[2], sha256: sha('z') }, 'installer-only')]).includes('一致しない'), true);
  ok('照合: 宛先に $0 などの未解決トークンが残れば落ちる', tokenCase('$0').includes('未解決の NSIS トークン'), true);
  ok('照合: $0 を併記した宛先も拒否する', tokenCase('$0 -> $TEMP\\x.exe').includes('未解決の NSIS トークン'), true);
  ok('照合: offset が違えば落ちる', check([good[0], good[1], row({ ...residuals[2], offset: '2' }, 'installer-only')]).includes('一致しない'), true);
  ok('照合: $R0・$v3・$SH(...)・$LANG(...) も未解決として落ちる', ['$R0', '$v3\\x', '$SH(csidl 0x1a/0x1a)\\y', '$LANG(1)\\z'].map((t) => tokenCase(t).includes('未解決の NSIS トークン')), [true, true, true, true]);
  const plain = { ...residuals[0], target: 'Plain.dll' };
  ok('照合: installer-only の宛先が $PLUGINSDIR・$TEMP でなければ落ちる', check([row(plain, 'installer-only'), good[1], good[2]], [plain, residuals[1], residuals[2]]).includes('installer-only の宛先が'), true);
}

// 7. 分類表の CLI 照合(第 3 引数): 全残余が分類され宛先が一致すれば 0 で表を書く。1 件でも欠ければ非 0 で終わり、表を作らない
{
  const C = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-cls-'));
  try {
    const inst = path.join(C, 'installer.exe');
    fs.writeFileSync(inst, nsisInstaller(FILES));
    const { Installer, streamFile } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const insp = new Installer(inst);
    let residuals;
    try {
      const sc = new Script(insp);
      const { includedEntryNums } = m.inspectInstallTree(sc, 'install');
      residuals = m.collectResidualExtracts(sc, includedEntryNums, (off) => streamFile(insp, sc.info.dataStart, off));
    } finally {
      insp.close();
    }
    const H = 'entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\tclass\tguest\tevidence';
    const writeClasses = (name, rs) => {
      const f = path.join(C, name);
      const body = rs.map((r) => [r.entry, r.location, r.reason, r.target, r.offset, r.bytes, r.sha256, 'installer-only', '', 'evidence'].join('\t'));
      fs.writeFileSync(f, ['# comment', H, ...body].join('\n') + '\n');
      return f;
    };
    ok('前提: FILES の残余は $0 -> $TEMP と $PLUGINSDIR の 2 件', residuals.length, 2);

    const outOk = path.join(C, 'ok.tsv');
    const okRun = spawnSync(process.execPath, [TOOL, inst, outOk, writeClasses('classes-ok.tsv', residuals)], { encoding: 'utf8' });
    ok('CLI 分類表: 全残余が分類され宛先が一致すれば終了コード 0 で表を書き、残余の分類を報告する', [okRun.status, fs.existsSync(outOk), okRun.stdout.includes('残余の分類')], [0, true, true]);

    const outMissing = path.join(C, 'missing.tsv');
    const missRun = spawnSync(process.execPath, [TOOL, inst, outMissing, writeClasses('classes-missing.tsv', residuals.slice(1))], { encoding: 'utf8' });
    ok('CLI 分類表: 分類の無い残余が 1 件でもあれば非 0 で終わり、表を作らない', [missRun.status !== 0, fs.existsSync(outMissing)], [true, false]);
  } finally {
    fs.rmSync(C, { recursive: true, force: true });
  }
}

// 8. コミット済みの分類表と表の整合(実物の出力は使わない): 語彙は残余の導出と同じ、クラスは既知、installer-only は $PLUGINSDIR・$TEMP 宛て、
// installer-or-os-only は固定 SHA-256、in-tree は表の同じ guest と同じ bytes・sha256
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const classes = m.parseResidualClasses(read('inputs/installer-residuals.tsv'));
  const inventory = read('inputs/installer-files.tsv')
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('#'))
    .slice(1)
    .map((l) => {
      const [guest, bytes, digest] = l.split('\t');
      return { guest, bytes, sha256: digest };
    });
  const byGuest = new Map(inventory.map((x) => [x.guest.toLowerCase(), x]));
  const inTree = classes.filter((c) => c.class === 'in-tree');
  ok('コミット済みの分類表: 173 件(RESIDUALS の全件)', classes.length, 173);
  ok('コミット済みの分類表: 各行の reason は残余の導出と同じ語彙', classes.filter((c) => c.reason !== m.residualReason(c.location, c.target)).map((c) => c.entry), []);
  ok('コミット済みの分類表: 各行の class は既知', classes.filter((c) => !m.RESIDUAL_CLASSES.has(c.class)).map((c) => c.entry), []);
  ok('コミット済みの分類表: installer-only の宛先は $PLUGINSDIR・$TEMP', classes.filter((c) => c.class === 'installer-only' && !/^\$(?:PLUGINSDIR|TEMP)(?:\\|$)/i.test(c.target)).map((c) => c.entry), []);
  ok('コミット済みの分類表: installer-or-os-only は固定 SHA-256 だけ', classes.filter((c) => c.class === 'installer-or-os-only' && !m.INSTALLER_OR_OS_ONLY_SHA256.has(c.sha256)).map((c) => c.entry), []);
  ok('コミット済みの分類表: in-tree の guest は表に在り、bytes・sha256 が残余と同じ', inTree.filter((c) => { const g = byGuest.get(c.guest.toLowerCase()); return !g || g.bytes !== c.bytes || g.sha256 !== c.sha256; }).map((c) => c.entry), []);
  ok('コミット済みの表: 行数は 27,401(OP_EXTRACTFILE 27,574 − 残余 173)', inventory.length, 27401);
  ok('コミット済みの表: guest に NSIS の変数トークンが無い', inventory.filter((x) => x.guest.includes('$')).map((x) => x.guest), []);
}

process.exitCode = failed ? 1 : 0;
