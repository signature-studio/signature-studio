#!/usr/bin/env node
// spec/installer-files.test.mjs : tools/installer-files.mjs(インストーラの全ファイルの表)を確かめる。実物のインストーラは使わない。
// NSIS は合成する(ヘッダは LZMA1 で圧縮する。テストの中の小さな符号化器で作る。ファイルの中身は無圧縮)。PE はダミーの物を作る。
// 一時ファイルはリポジトリの .tmp-spec-fi-* に作り、終わったら消す。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
  ['$TEMP', 25],
  ['$PLUGINSDIR', 26],
]);
const NSIS_TOKEN_RE = /(\$(?:INSTDIR|TEMP|PLUGINSDIR|R[0-9]|[0-9])(?![0-9A-Za-z_]))/g;

// 合成の NSIS: files を Section 0 に並べ、任意で extraSections (Section 1..) や rawOps (Section 0 末尾の任意命令) を追加する。
function nsisInstaller(files, { extraSections = [], extraRawOps = [], outsideOps = [] } = {}) {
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
    if (f.betweenOps) for (const op of f.betweenOps) entries.push(typeof op === 'function' ? op(str, entries.length) : op);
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
  for (const fn of outsideOps) entries.push(fn(str, entries.length));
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
  { dir: 'Data\\Resolved', name: '$0', assignVar: [0, 'resolved.bin'], betweenOps: [[11, 0, 0, 0, 0, 0, 0]], data: Buffer.from('resolved payload') },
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
    ok('residualsTsv: 9 列見出し(window と stop を含む)で会社名や Program Files を伏せている', [rText.split('\n')[0], /Image-Line|Program Files/.test(rText)], ['entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\twindow\tstop', false]);
    ok('residualsTsv: 未解決の登録変数の行以外は window 列が空(節の外の残余も、解決した登録変数は空)', residuals.filter((r) => r.reason !== 'unresolved-register').map((r) => r.window), ['', '', '', '', '']);
    ok('residualsTsv: 解決済み $0 -> $TEMP(セクション 0 と 1 の両方)と非 section0 対象を記録する', [
      rText.includes('$0 -> $TEMP\\bootstrap.exe'),
      rText.includes('section:1\ttemp-or-pluginsdir\t$0 -> $TEMP\\sec1.exe\t'),
      rText.includes('<progfiles>\\<vendor>\\ASIO\\asio.dll'),
    ], [true, true, true]);
    ok('formatOpcodeHistogram: 全スクリプト命令の生 opcode 番号ヒストグラムを返す', m.formatOpcodeHistogram(sc), '11:6,20:6,27:2,99:2');
    ok('opcodesTsv: 見出し opcode・count の次に、番号順の 2 列(OPCODES.tsv)', m.opcodesTsv(sc), 'opcode\tcount\n11\t6\n20\t6\n27\t2\n99\t2\n');
    ok('RESERVED_TOP_NAMES: OPCODES.tsv は予約済みのトップ名(--from-dir の走査で除く)', [m.RESERVED_TOP_NAMES.has('opcodes.tsv'), m.RESERVED_TOP_NAMES.has('residuals.tsv')], [true, true]);
  } finally {
    resInst.close();
  }

  // 残余の window: 節の中の未解決の登録変数は、代入(あれば)から当該命令まで、代入が無ければ節の先頭から当該命令まで。未知の命令 99 を挟んでもよい
  const winSec = path.join(T, 'window-section.exe');
  fs.writeFileSync(
    winSec,
    nsisInstaller([
      { dir: 'Data', name: '$0', assignVar: [0, 'a.bin'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('a') },
      { dir: '', name: '$1', data: Buffer.from('b') },
    ]),
  );
  const winSecInst = new Installer(winSec);
  try {
    const sc = new Script(winSecInst);
    const rows = m.collectResidualExtracts(sc, new Set(), (off) => streamFile(winSecInst, sc.info.dataStart, off)).map((r) => [r.entry, r.reason, r.window, r.stop]);
    const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i).map((k) => `${k}:${sc.words[k].join(',')}`).join(';');
    ok('collectResidualExtracts: 節の中の未解決の登録変数の window は、代入から当該命令まで(代入が無ければ節の先頭から)。stop は未知の命令 99 で打ち切られた理由', rows, [
      [3, 'unresolved-register', span(1, 3), 'unknown-opcode:99'],
      [5, 'unresolved-register', span(0, 5), 'unknown-opcode:99'],
    ]);
    ok('collectResidualExtracts: 代入から当該命令までの window は、代入(27)と未知の命令(99)を含み、当該命令(20)で終わる', [rows[0][2].startsWith('1:27,0,'), rows[0][2].includes(';2:99,0,0,0,0,0,0;'), rows[0][2].split(';').at(-1).startsWith('3:20,1,')], [true, true, true]);
  } finally {
    winSecInst.close();
  }

  // 残余の stop 列(止まった理由)。解決できた行は空、セクション外は outside-section。理由ごとに、合成の 1 件を入れて期待の値を見る
  let stopSeq = 0;
  const stopOf = (files, opts) => {
    const file = path.join(T, `stop-${stopSeq++}.exe`);
    fs.writeFileSync(file, nsisInstaller(files, opts));
    const reader = new Installer(file);
    try {
      return m.collectResidualExtracts(new Script(reader), new Set()).map((r) => r.stop);
    } finally {
      reader.close();
    }
  };
  ok('collectResidualExtracts: 代入の無い $0 の理由は no-assignment', stopOf([{ dir: '', name: '$0', data: Buffer.from('a') }]), ['no-assignment']);
  ok('collectResidualExtracts: 間の部分代入(開始位置あり)の理由は partial-assignment', stopOf([{ dir: '', name: '$0', betweenOps: [(str) => [27, 0, str('a.bin'), 5, 0, 0, 0]], data: Buffer.from('a') }]), ['partial-assignment']);
  ok('collectResidualExtracts: 間の未知の番号 99 の理由は unknown-opcode:99', stopOf([{ dir: '', name: '$0', assignVar: [0, 'a.bin'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('a') }]), ['unknown-opcode:99']);
  // 節の外の未知の命令(命令 3)が、代入(命令 1)の後の抽出(命令 2)へ飛ぶ。対照として、飛び先が代入(命令 1)だけなら解決する
  ok('collectResidualExtracts: 節の外の分岐が代入の後の抽出(命令 2)へ飛べば、理由は jump-target:2', stopOf([{ dir: '', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('a') }], { outsideOps: [() => [2, 2, 0, 0, 0, 0, 0]] }), ['jump-target:2']);
  ok('collectResidualExtracts: 対照: 節の外の分岐が代入(命令 1)へ飛ぶだけなら、解決して stop は空', stopOf([{ dir: '', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('a') }], { outsideOps: [() => [2, 1, 0, 0, 0, 0, 0]] }), ['']);
  ok('collectResidualExtracts: 節の外の EW_EXTRACTFILE の理由は outside-section(節の中の解決済みの行は空)', stopOf([{ dir: 'Data', name: 'a.dat', data: Buffer.from('a') }], { outsideOps: [(str) => [20, 1, str('$0'), 0, 0, 0, 0]] }), ['', 'outside-section']);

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

    // 登録変数を書かない命令(OP_CREATEDIR。出力先は変えない)を 5 個挟む。分類 a の命令は打ち切りの対象ではない
    const createDirOnly = (i) => (str) => [11, str(`$INSTDIR\\Misc${i}`), 0, 0, 0, 0, 0];
    const farCreateDir = readGuests([{ dir: 'Data\\FarDir', name: '$0', assignVar: [0, 'fardir.bin'], betweenOps: [0, 1, 2, 3, 4].map(createDirOnly), data: Buffer.from('fardir') }]);
    ok('(a) 代入と抽出の間に、登録変数を書かない命令(OP_CREATEDIR を 5 個)を挟んでも、代入の値で解決する', farCreateDir, { failed: false, guests: ['Data\\FarDir\\fardir.bin'] });

    // 出力先が $INSTDIR の外でも、値は $INSTDIR 配下かもしれない。出力先を問わず未解決で落ち、表を作らない
    const unresolvedOutside = readGuests([{ outPath: 'D:\\Elsewhere\\Out', name: '$0', assignVar: [0, '$INSTDIR\\Data\\Hidden\\x.dll'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('hidden') }]);
    ok('(c) 出力先が $INSTDIR の外でも、間に同じ変数を書き得る命令(番号 99)があれば、未解決で非 0 終了し表を作らない', unresolvedOutside, { failed: true, guests: null });
    const noAssignOutside = readGuests([{ outPath: 'D:\\Elsewhere\\Out', name: '$0', data: Buffer.from('none') }]);
    ok('(c) 出力先が $INSTDIR の外で、代入の無い登録変数も、未解決で非 0 終了し表を作らない', noAssignOutside, { failed: true, guests: null });

    const over = readGuests([{ dir: 'Data\\Over', name: '$0', assignVar: [0, 'first.bin'], betweenOps: [overwrite], data: Buffer.from('over') }]);
    ok('(b) 後の代入が前の代入を上書きする(近い方の値で解決する)', over, { failed: false, guests: ['Data\\Over\\second.bin'] });

    const unknownWriter = readGuests([{ dir: 'Data\\Blocked', name: '$0', assignVar: [0, 'blocked.bin'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('blocked') }]);
    ok('(c) 代入と抽出の間に、同じ変数を書き得る命令(番号 99)があれば、未解決で非 0 終了し出力を作らない', unknownWriter, { failed: true, guests: null });

    // nsis.mjs の分類表: 11(EW_CREATEDIR)は $OUTDIR を変え得るが登録変数を書かない。
    const createDirBetween = readGuests([{ dir: 'Data\\Blocked', name: '$0', assignVar: [0, 'blocked.bin'], betweenOps: [[11, 0, 0, 0, 0, 0, 0]], data: Buffer.from('blocked') }]);
    ok('(c) OP_CREATEDIR(11) は登録変数を書かない(分類 a)ので、間にあっても打ち切らず解決する', createDirBetween, { failed: false, guests: ['Data\\Blocked\\blocked.bin'] });

    for (const opcode of [5, 6, 12, 14, 15, 17, 18, 19]) {
      const unverified = readGuests([{ dir: 'Data\\Blocked', name: '$0', assignVar: [0, 'blocked.bin'], betweenOps: [[opcode, 0, 0, 0, 0, 0, 0]], data: Buffer.from('blocked') }]);
      ok(`(c) 未確認の番号 ${opcode} は飛び先候補が区間外でも、登録変数を書き得るので未解決で落ちる`, unverified, { failed: true, guests: null });
    }

    const branchInside = readGuests([{ dir: 'Data\\Inside', name: '$0', assignVar: [0, 'in.bin'], betweenOps: [(str, at) => [2, at + 1, 0, 0, 0, 0, 0]], data: Buffer.from('in') }]);
    ok('(c) 代入と抽出の間の未知命令(2)の飛び先候補が抽出の位置なら、未解決で落ちる', branchInside, { failed: true, guests: null });

    // 代入より前の分岐が、代入の後から抽出までの位置へ飛ぶ(直線の列では見えない)。飛ばない対照の場合は解決する
    const branchFromBefore = (landOn, op = 2, slot = 1) => {
      const pre = [op, 0, 0, 0, 0, 0, 0];
      return readGuests([
        { dir: '', name: 'Pre.dat', betweenOps: [pre], data: Buffer.from('pre') },
        {
          dir: 'Data\\Jump',
          name: '$0',
          assignVar: [0, 'jumped.bin'],
          betweenOps: [
            unrelated,
            (str, at) => {
              if (landOn) pre[slot] = at + 1;
              return unrelated(str);
            },
          ],
          data: Buffer.from('jump'),
        },
      ]);
    };
    ok('(c) 代入より前の分岐が、代入の後から抽出までの位置へ飛べば、未解決で落ちる', branchFromBefore(true), { failed: true, guests: null });
    ok('(c) 対照: 同じ分岐が飛び先を代入の前に持つなら、解決する', branchFromBefore(false), { failed: false, guests: ['Data\\Jump\\jumped.bin', 'Pre.dat'] });

    // 表に無い番号は飛び先のオペランドが分からないので、6 個のどれが飛び先でも落ちる
    ok('(c) 代入より前の未知の番号(28)の飛び先が、代入の後から抽出までの位置なら、未解決で落ちる', branchFromBefore(true, 28), { failed: true, guests: null });
    ok('(c) 未知の番号(22)の飛び先が、操作数の最後(6 番目)にあっても、未解決で落ちる', branchFromBefore(true, 22, 6), { failed: true, guests: null });
    ok('(c) 未確認の番号(14)も最後のオペランドを飛び先候補として扱う', branchFromBefore(true, 14, 6), { failed: true, guests: null });
    ok('(c) 対照: 未知の番号(22)の飛び先が代入の前なら、解決する', branchFromBefore(false, 22), { failed: false, guests: ['Data\\Jump\\jumped.bin', 'Pre.dat'] });

    // 代入と抽出の区間の外の分岐が、区間の中の抽出の位置へ飛ぶ場合も同じく落ちる
    const branchFromOutside = (landOn) => {
      let extractAt = -1;
      return readGuests(
        [
          {
            dir: 'Data\\Outside',
            name: '$0',
            assignVar: [0, 'out.bin'],
            betweenOps: [
              unrelated,
              (str, at) => {
                extractAt = at + 1;
                return unrelated(str);
              },
            ],
            data: Buffer.from('out'),
          },
        ],
        { outsideOps: [() => [2, landOn ? extractAt : 0, 0, 0, 0, 0, 0]] },
      );
    };
    ok('(c) 区間の外の分岐が抽出の位置へ飛べば、未解決で落ちる', branchFromOutside(true), { failed: true, guests: null });
    ok('(c) 対照: 区間の外の分岐が飛ばなければ、解決する', branchFromOutside(false), { failed: false, guests: ['Data\\Outside\\out.bin'] });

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

    // 代入の値の $OUTDIR は代入の時点の出力先で展開する。代入と抽出の間で SetOutPath が変わっても、A 配下の x.dll になる(B 配下にしない)
    const setOutPathB = (str) => [11, str('$INSTDIR\\Data\\B'), 1, 0, 0, 0, 0];
    const outdirAtAssign = readGuests([{ dir: 'Data\\A', name: '$0', assignVar: [0, '$OUTDIR\\x.dll'], betweenOps: [setOutPathB], data: Buffer.from('x') }]);
    ok('(f) 代入の $OUTDIR は代入の時点の出力先で展開する(間の SetOutPath で変わっても、A 配下の x.dll に解決する)', outdirAtAssign, { failed: false, guests: ['Data\\A\\x.dll'] });

    // 相対名は抽出の時点の出力先の下に入る(NSIS の抽出の規則)。代入時の出力先ではない
    const relativeAtExtract = readGuests([{ dir: 'Data\\A', name: '$0', assignVar: [0, 'rel.bin'], betweenOps: [setOutPathB], data: Buffer.from('r') }]);
    ok('(f) 代入が相対名なら、抽出の時点の出力先(B)の下に入る', relativeAtExtract, { failed: false, guests: ['Data\\B\\rel.bin'] });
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

process.exitCode = failed ? 1 : 0;
