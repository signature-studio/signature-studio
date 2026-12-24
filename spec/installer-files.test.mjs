#!/usr/bin/env node
// spec/installer-files.test.mjs : tools/installer-files.mjs(インストーラの全ファイルの表)を確かめる。実物のインストーラは使わない。
// NSIS は合成する(ヘッダは LZMA1 で圧縮する。テストの中の小さな符号化器で作る。ファイルの中身は無圧縮)。PE はダミーの物を作る。
// 一時ファイルはリポジトリの .tmp-spec-fi-* に作り、終わったら消す。終了コード 0 = 全部通った。
// 10 節は、コミット済みの実物の表 inputs/installer-files.tsv・inputs/installer-residuals.tsv を読む(展開ツリーは読まない)。
// 再生成(lift/out-app/host-extra/resources は restore-engine-worker が読み取り専用で復元する):
//   node tools/installer-files.mjs --from-dir lift/out-app/host-extra/resources inputs/installer-files.tsv
//   node tools/installer-files.mjs --classify-residuals lift/out-app/host-extra/resources inputs/installer-residuals.tsv
// 照合(--classify-residuals が fail-closed で確かめる): 展開 27,401 件(EXTRACTS.tsv の written)+ 残余 173 件 = 全 OP_EXTRACTFILE 27,574 件(OPCODES.tsv の opcode 20)。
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
    ok('residualsTsv: 10 列見出し(window・stop・source を含む)で会社名や Program Files を伏せている', [rText.split('\n')[0], /Image-Line|Program Files/.test(rText)], ['entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\twindow\tstop\tsource', false]);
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
  ok('collectResidualExtracts: 節の外の分岐が代入の後の抽出(命令 2)へ飛べば、理由は jump-target:2', stopOf([{ dir: '', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('a') }], { outsideOps: [() => [2, 3, 0, 0, 0, 0, 0]] }), ['jump-target:2']);
  ok('collectResidualExtracts: 対照: 節の外の分岐が代入(命令 1)へ飛ぶだけなら、解決して stop は空', stopOf([{ dir: '', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('a') }], { outsideOps: [() => [2, 2, 0, 0, 0, 0, 0]] }), ['']);
  ok('collectResidualExtracts: 節の外の $0 で代入が無い理由は no-assignment(節の中の解決済みの行は空)', stopOf([{ dir: 'Data', name: 'a.dat', data: Buffer.from('a') }], { outsideOps: [(str) => [20, 1, str('$0'), 0, 0, 0, 0]] }), ['', 'no-assignment']);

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

    const branchInside = readGuests([{ dir: 'Data\\Inside', name: '$0', assignVar: [0, 'in.bin'], betweenOps: [(str, at) => [2, at + 2, 0, 0, 0, 0, 0]], data: Buffer.from('in') }]);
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
              if (landOn) pre[slot] = at + 2;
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
        { outsideOps: [() => [2, landOn ? extractAt + 1 : 0, 0, 0, 0, 0, 0]] },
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

// 6. 残余の機械分類(classifyResiduals・treeGuestBySha・assertResidualTotals)と、--classify-residuals の fail-closed(合成の展開ツリー)
{
  const inventory = [{ guest: 'Plugins\\Fruity\\a.dll', bytes: '3', sha256: sha256(Buffer.from('aaa')), kind: 'dll', imports: '' }];
  const residual = (over) => ({ entry: '1', location: 'outside-section', reason: 'outside-section', target: 'x.wav', offset: '0', bytes: '3', sha256: sha256(Buffer.from('zzz')), window: '', ...over });
  const classOf = (rows, inv = inventory, osOnly) => m.classifyResiduals(rows, inv, osOnly).map((r) => [r.class, r.guest, r.target]);
  ok('分類: $PLUGINSDIR 宛てと、解決後の $TEMP 宛て($0 -> $TEMP\\b.exe の右側)は installer-only', classOf([residual({ target: '$PLUGINSDIR\\a.dll' }), residual({ target: '$0 -> $TEMP\\b.exe' })]), [
    ['installer-only', '', '$PLUGINSDIR\\a.dll'],
    ['installer-only', '', '$TEMP\\b.exe'],
  ]);
  ok('分類: 展開ツリーと同じ sha256 は in-tree(guest はツリーの物)', classOf([residual({ target: 'a.dll', sha256: sha256(Buffer.from('aaa')) })]), [['in-tree', 'Plugins\\Fruity\\a.dll', 'a.dll']]);
  ok('分類: 既定の OS 用の集合は、実測で Windows 専用と判断した 5 件(entry 24・26・28・30・58)。名前はファイル名だけ', [
    [...m.OS_ONLY_SHA256.values()],
    [...m.OS_ONLY_SHA256.keys()].every((k) => /^[0-9a-f]{64}$/.test(k)),
  ], [['ILWASAPI2ASIO.dll', 'ILWASAPI2ASIO_x64.dll', 'registerAsioDriver.bat', 'unregisterAsioDriver.bat', 'uninstall.exe'], true]);
  ok('分類: 既定の集合に無い物は、OS 用でなければ unplaced-fl-payload(fail-closed)', classOf([residual({ target: 'registerAsioDriver.bat', sha256: sha256(Buffer.from('bat')) })]), [['unplaced-fl-payload', '', 'registerAsioDriver.bat']]);
  ok('分類: $TEMPLATES(SHELL の別の変数)の残余は $TEMP と取り違えず、宛先未導出の unplaced-fl-payload(黙って捨てない)', classOf([residual({ target: '$0 -> $TEMPLATES\\x.flp' })]), [['unplaced-fl-payload', '', '$TEMPLATES\\x.flp']]);
  const osBytes = Buffer.from('synthetic os-only payload');
  ok('分類: 注入した OS 用の集合で installer-or-os-only(規則の検証。値は合成)', classOf([residual({ target: 'x.bat', sha256: sha256(osBytes) })], inventory, new Map([[sha256(osBytes), 'synthetic.bat']])), [
    ['installer-or-os-only', '', 'x.bat'],
  ]);
  ok('分類: 注入した OS 用の集合では、導けた宛先(placed)も installer-or-os-only が優先する', classOf([residual({ target: 'x.bat -> Data\\Func\\x.bat', reason: 'placed-outside-section', sha256: sha256(osBytes) })], inventory, new Map([[sha256(osBytes), 'synthetic.bat']])), [
    ['installer-or-os-only', '', 'Data\\Func\\x.bat'],
  ]);
  ok('分類: 導けた宛先(placed-outside-section)は placed-fl-payload で、guest は導いた宛先', classOf([residual({ target: 'x.wav -> Data\\Func\\x.wav', reason: 'placed-outside-section' })]), [
    ['placed-fl-payload', 'Data\\Func\\x.wav', 'Data\\Func\\x.wav'],
  ]);
  ok('分類: 導けた宛先は、展開ツリーに同じ sha256 があっても placed-fl-payload が優先する', classOf([residual({ target: 'x.wav -> Data\\Func\\x.wav', reason: 'placed-outside-section', sha256: sha256(Buffer.from('aaa')) })]), [
    ['placed-fl-payload', 'Data\\Func\\x.wav', 'Data\\Func\\x.wav'],
  ]);
  ok('分類: 宛先が決まらない残余は unplaced-fl-payload(黙って捨てない)', classOf([residual({ target: '$0', reason: 'unresolved-register', window: '1:20,0,0,0,0,0,0' })]), [['unplaced-fl-payload', '', '$0']]);
  ok('分類: 出力の分類は RESIDUAL_CLASSES のどれか(未知の分類は作らない)', m.classifyResiduals([residual({ target: 'q.bin' }), residual({ target: '$TEMP\\z' })], inventory).every((r) => m.RESIDUAL_CLASSES.includes(r.class)), true);
  ok('分類: 同じ sha256 の展開ツリーが複数あれば、表の先の guest(treeGuestBySha と同じ)', classOf([residual({ sha256: sha256(Buffer.from('dup')) })], [
    { guest: 'Shared\\a.dll', sha256: sha256(Buffer.from('dup')) },
    { guest: 'Plugins\\b.dll', sha256: sha256(Buffer.from('dup')) },
  ]), [['in-tree', 'Shared\\a.dll', 'x.wav']]);
  ok('treeGuestBySha: 同じ sha256 は表の先の行(後の行で上書きしない)', [...m.treeGuestBySha([{ guest: 'A', sha256: 's' }, { guest: 'B', sha256: 's' }]).entries()], [['s', 'A']]);
  const totalsOk = (t, r, e) => {
    try { m.assertResidualTotals(t, r, e); return true; } catch { return false; }
  };
  ok('照合: 表 + 残余 = 全 OP_EXTRACTFILE なら通る', [totalsOk(2, 3, 5), totalsOk(2, 2, 5)], [true, false]);
  const rejectedGuest = (g) => {
    try { m.assertSafeGuest(g, 'test'); return false; } catch { return true; }
  };
  ok('未解決の NSIS トークン($SH(...)・$LANG(...)・リテラルの $INSTDIR・$OUTDIR)を guest に含めば拒否する', [
    rejectedGuest('$SH(csidl 0x05)\\x.dll'), rejectedGuest('$LANG(1)\\x.dll'), rejectedGuest('$INSTDIR\\x.dll'), rejectedGuest('Data\\$OUTDIR\\x.dll'),
  ], [true, true, true, true]);
  ok('未解決の登録変数($v<n>・$R0)を guest に含めば拒否する(assertSafeGuest に直接渡す)', [
    rejectedGuest('$v1\\x.dll'), rejectedGuest('Data\\$v42\\x.dll'), rejectedGuest('$R0\\x.dll'), rejectedGuest('Data\\$R9'),
  ], [true, true, true, true]);
  const dirs = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-cls-'));
  try {
    // written: 展開した OP_EXTRACTFILE の命令数(EXTRACTS.tsv。既定は表の行数)
    const makeDir = (name, { manifest, residuals, extractCount, written = manifest.length }) => {
      const d = path.join(dirs, name);
      for (const [guest, data] of manifest) {
        const p = path.join(d, ...guest.split('\\'));
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, data);
      }
      fs.writeFileSync(path.join(d, 'MANIFEST.tsv'), ['guest\tbytes\tsha256', ...manifest.map(([guest, data]) => `${guest}\t${data.length}\t${sha256(data)}`)].join('\n') + '\n');
      const rows = residuals.map((r) => [r.entry, 'outside-section', r.reason, r.target, '0', '3', sha256(Buffer.from('zzz')), r.window ?? '', r.stop ?? '', r.source ?? ''].join('\t'));
      fs.writeFileSync(path.join(d, 'RESIDUALS.tsv'), ['entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\twindow\tstop\tsource', ...rows].join('\n') + '\n');
      fs.writeFileSync(path.join(d, 'OPCODES.tsv'), `opcode\tcount\n20\t${extractCount}\n`);
      fs.writeFileSync(path.join(d, 'EXTRACTS.tsv'), `written\n${written}\n`);
      return d;
    };
    const runClassify = (d) => {
      const out = path.join(d, 'out.tsv');
      const run = spawnSync(process.execPath, [TOOL, '--classify-residuals', d, out], { encoding: 'utf8' });
      return { status: run.status, out, err: run.stderr };
    };
    const prog = Buffer.from('MZ program');
    const placedData = Buffer.from('placed payload');
    const plain = makeDir('unplaced', {
      manifest: [['Program.exe', prog]],
      residuals: [{ entry: '4', reason: 'unresolved-register', target: '$0', window: '1:20,0,0,0,0,0,0', stop: 'no-assignment' }],
      extractCount: 2,
    });
    const unplacedRun = runClassify(plain);
    ok('--classify-residuals: 宛先が未導出(unplaced-fl-payload)の残余があれば、終了コード 1 で表を書かない。エラーには各命令の停止理由を出す', [unplacedRun.status, fs.existsSync(unplacedRun.out), unplacedRun.err.includes('unplaced-fl-payload'), unplacedRun.err.includes('4(no-assignment)')], [1, false, true, true]);
    const placed = makeDir('placed', {
      manifest: [['Program.exe', prog], ['Data\\Func\\x.wav', placedData]],
      residuals: [
        { entry: '3', reason: 'placed-outside-section', target: 'x.wav -> Data\\Func\\x.wav' },
        { entry: '4', reason: 'temp-or-pluginsdir', target: '$PLUGINSDIR\\t.dll' },
      ],
      extractCount: 3,
    });
    const placedRun = runClassify(placed);
    const placedRows = fs.existsSync(placedRun.out) ? fs.readFileSync(placedRun.out, 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#')).slice(1).map((l) => l.split('\t')) : [];
    ok('--classify-residuals: 導けた宛先の行は表にも入るが、二重に数えず照合が通り、placed-fl-payload の guest を書く', [
      placedRun.status,
      placedRows.map((c) => [c[0], c[7], c[8]]),
    ], [0, [['3', 'placed-fl-payload', 'Data\\Func\\x.wav'], ['4', 'installer-only', '']]]);
    const mismatch = makeDir('mismatch', {
      manifest: [['Program.exe', prog], ['Data\\Func\\x.wav', placedData]],
      residuals: [{ entry: '3', reason: 'placed-outside-section', target: 'x.wav -> Data\\Func\\x.wav' }],
      extractCount: 4,
    });
    ok('--classify-residuals: 表と残余の合計が全 OP_EXTRACTFILE と一致しなければ、終了コード 1 で何も書かない', [runClassify(mismatch).status, fs.existsSync(path.join(mismatch, 'out.tsv'))], [1, false]);
  } finally {
    fs.rmSync(dirs, { recursive: true, force: true });
  }
}

// 8. セクション外の関数内の宛先(outsideSectionGuest): 直前の SetOutPath と登録変数の代入から導く。導けない物は残余のまま(outside-section)
{
  const { Installer, streamFile } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
  const { Script, landingSourcesOf, outsideSectionGuest } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
  const O = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-outside-'));
  let seqOut = 0;
  const outsideRows = (outsideOps) => {
    const file = path.join(O, `o-${seqOut++}.exe`);
    fs.writeFileSync(file, nsisInstaller([], { outsideOps }));
    const inst = new Installer(file);
    try {
      return m.collectResidualExtracts(new Script(inst), new Set());
    } finally {
      inst.close();
    }
  };
  const outside = (outsideOps) => outsideRows(outsideOps).map((r) => [r.reason, r.target]);
  const setOut = (dir) => (str) => [11, str(dir), 1, 0, 0, 0, 0];
  const extract = (name) => (str) => [20, 1, str(name), 0, 0, 0, 0];
  const assign = (reg, value) => (str) => [27, reg, str(value), 0, 0, 0, 0];
  const unknown = (str) => [99, 0, 0, 0, 0, 0, 0];
  try {
    ok('(g) セクション外: SetOutPath の下の文字列の宛先は導出する(target は 元の名 -> $INSTDIR 配下の相対パス)', outside([setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]), [
      ['placed-outside-section', 'x.wav -> Data\\Func\\x.wav'],
    ]);
    ok('(g) セクション外: 宛先が導出できた残余は stop が空(placed-outside-section は止まった理由を持たない)', outsideRows([setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]).map((r) => [r.reason, r.stop]), [
      ['placed-outside-section', ''],
    ]);
    ok('(g) セクション外: 宛先が導出できない残余の reason は outside-section のまま、stop は止まった理由(SetOutPath が無い)', outsideRows([extract('x.wav')]).map((r) => [r.reason, r.stop]), [
      ['outside-section', 'no-setoutpath'],
    ]);
    // 停止理由ごとの stop 列。導けた宛先の stop は空、導けない宛先は止まった理由(規則は変えず、理由だけを返す)
    const stops = (ops) => outsideRows(ops).map((r) => r.stop);
    const unknownOp = (str) => [99, 0, 0, 0, 0, 0, 0];
    const partial = (str) => [27, 0, str('a.bin'), 5, 0, 0, 0];
    ok('(i) stop: SetOutPath の下の文字列の宛先が導けたら、stop は空', stops([setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]), ['']);
    ok('(i) stop: SetOutPath と抽出の間の未知の命令(99)は unknown-opcode:99', stops([setOut('$INSTDIR\\Data\\Func'), unknownOp, extract('x.wav')]), ['unknown-opcode:99']);
    // 番号 10(EW_SETFILEATTRIBUTES)は [文字列, 属性値] で、飛ばず、$OUTDIR も登録変数も変えない(spec/nsis-source-evidence.tsv の用途 2)
    ok('(i) stop: SetOutPath と抽出の間の番号 10 は、属性の設定なので stop は空', stops([setOut('$INSTDIR\\Data\\Func'), (str) => [10, str('x.wav'), 32, 0, 0, 0, 0], extract('x.wav')]), ['']);
    ok('(i) outside: SetOutPath・番号 10・抽出の並びは、宛先を導出して placed-outside-section になる', outside([setOut('$INSTDIR\\Data\\Func'), (str) => [10, str('x.wav'), 32, 0, 0, 0, 0], extract('x.wav')]), [
      ['placed-outside-section', 'x.wav -> Data\\Func\\x.wav'],
    ]);
    // 番号 10 の操作数が抽出の位置(2)と一致しても、非ジャンプのオペランドは飛び先にならない(偽の jump-target を立てない)
    ok('(i) stop: 番号 10 の文字列の操作数が抽出の位置(2)と一致しても、飛び先にならず stop は空', stops([setOut('$INSTDIR\\Data\\Func'), (str) => [10, 2, 32, 0, 0, 0, 0], extract('x.wav')]), ['']);
    ok('(i) stop: 番号 10 の属性値の操作数が抽出の位置(2)と一致しても、飛び先にならず stop は空', stops([setOut('$INSTDIR\\Data\\Func'), (str) => [10, str('x.wav'), 2, 0, 0, 0, 0], extract('x.wav')]), ['']);
    ok('(i) stop: SetOutPath と抽出の間の $OUTDIR への代入は outdir-assigned', stops([setOut('$INSTDIR\\Data\\Func'), assign(22, 'z.bin'), extract('x.wav')]), ['outdir-assigned']);
    ok('(i) stop: SetOutPath と抽出の間へ飛ぶ分岐は jump-target:2', stops([(str, at) => [2, at + 3, 0, 0, 0, 0, 0], setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]), ['jump-target:2']);
    ok('(i) stop: 先行の SetOutPath が無い $OUTDIR は no-setoutpath', stops([setOut('$OUTDIR\\Sub'), extract('x.wav')]), ['no-setoutpath']);
    ok('(i) stop: SetOutPath の先が $_OUTDIR で、先行の代入が無ければ no-assignment', stops([setOut('$_OUTDIR\\Sub'), extract('x.wav')]), ['no-assignment']);
    ok('(i) stop: $OUTDIR の SetOutPath と抽出の間へ飛ぶ分岐は jump-target:2', stops([(str, at) => [2, at + 3, 0, 0, 0, 0, 0], setOut('$OUTDIR\\Sub'), extract('x.wav')]), ['jump-target:2']);
    ok('(i) stop: $OUTDIR の先の SetOutPath の範囲へ飛ぶ分岐は、再帰の先で jump-target:2', stops([(str, at) => [2, at + 3, 0, 0, 0, 0, 0], setOut('$INSTDIR\\Data'), setOut('$OUTDIR\\Sub'), extract('x.wav')]), ['jump-target:2']);
    ok('(i) stop: SetOutPath の先が $INSTDIR の外なら outside-instdir', stops([setOut('D:\\Elsewhere'), extract('x.wav')]), ['outside-instdir']);
    ok('(i) stop: SetOutPath の段が .. なら unsafe-segment', stops([setOut('$INSTDIR\\..\\Evil'), extract('x.wav')]), ['unsafe-segment']);
    ok('(i) stop: 代入の値が $_OUTDIR を指せば underscore-outdir', stops([setOut('$INSTDIR\\Data\\Func'), assign(0, '$_OUTDIR\\x.dll'), extract('$0')]), ['underscore-outdir']);
    ok('(i) stop: 代入の値が $PLUGINSDIR 宛てなら temp-or-pluginsdir', stops([setOut('$INSTDIR\\Data\\Func'), assign(0, '$PLUGINSDIR\\t.dll'), extract('$0')]), ['temp-or-pluginsdir']);
    ok('(i) stop: 代入の無い登録変数は no-assignment', stops([setOut('$INSTDIR\\Data\\Func'), extract('$0')]), ['no-assignment']);
    ok('(i) stop: 代入と抽出の間の部分代入は partial-assignment', stops([setOut('$INSTDIR\\Data\\Func'), assign(0, 'a.bin'), partial, extract('$0')]), ['partial-assignment']);
    ok('(i) stop: 代入と抽出の間の未知の命令(99)は、登録変数の代入の理由 unknown-opcode:99', stops([setOut('$INSTDIR\\Data\\Func'), assign(0, 'a.bin'), unknownOp, extract('$0')]), ['unknown-opcode:99']);
    ok('(i) stop: 導いた宛先に ":" が入れば unsafe-guest(assertSafeGuest。placedGuestOf の段)', stops([setOut('$INSTDIR\\Data\\Func'), extract('x:y.wav')]), ['unsafe-guest']);
    ok('(i) stop: 導いた宛先に未解決の登録変数($R0)が残れば unsafe-guest', stops([setOut('$INSTDIR\\Data\\$R0'), extract('x.wav')]), ['unsafe-guest']);
    ok('(i) stop: 導いた宛先が伏せ字の対象の名前(Image-Line)を含めば masked-name', stops([setOut('$INSTDIR\\Image-Line\\Data'), extract('x.wav')]), ['masked-name']);
    // 飛び先の出所(source 列): stop が jump-target:<t> の行だけ、飛び先を作った命令・操作数・値を持つ。他の stop の行は空
    const sources = (ops) => outsideRows(ops).map((r) => [r.stop, r.source]);
    ok('(i) source: 飛び先 2 の残余は、飛び先を作った未知の命令(番号 2・操作数 0・値 2)を持つ', sources([(str, at) => [2, at + 3, 0, 0, 0, 0, 0], setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]), [['jump-target:2', '0:2:0=2']]);
    ok('(i) source: 飛び先でない stop(unknown-opcode:99)の残余は、source が空', sources([setOut('$INSTDIR\\Data\\Func'), unknown, extract('x.wav')]), [['unknown-opcode:99', '']]);
    ok('(i) source: 導けた宛先の行は、source が空', sources([setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]), [['', '']]);
    // landingSourcesOf: 飛び先 t を作った未分類の命令と操作数を、命令の順に返す。分類済みの命令(11)の操作数は飛び先を作らない
    const landingFile = path.join(O, `landing-${seqOut++}.exe`);
    fs.writeFileSync(landingFile, nsisInstaller([], {
      outsideOps: [() => [2, 3, 0, 0, 0, 0, 0], () => [2, 0, 3, 0, 0, 0, 0], () => [99, 0, 0, 0, 0, 0, 0], () => [11, 2, 1, 0, 0, 0, 0]],
    }));
    const landingInst = new Installer(landingFile);
    let landing;
    try {
      const sc = new Script(landingInst);
      landing = [2, 1, 0].map((t) => landingSourcesOf(sc, t));
    } finally {
      landingInst.close();
    }
    ok('landingSourcesOf: 飛び先 2 を作るのは未分類の命令 0(操作数 0)と 1(操作数 1)で、命令の順。分類済みの 11 の操作数は含めない', landing[0], [
      { n: 0, op: 2, operandIndex: 0, value: 2 },
      { n: 1, op: 2, operandIndex: 1, value: 2 },
    ]);
    ok('landingSourcesOf: 飛び先でない 1 と、範囲外の 0 は []', [landing[1], landing[2]], [[], []]);
    // 番号 33 は飛び先の候補にしない(標準の PUSHPOP と見なす。NON_BRANCH_UNKNOWN_OPCODES)。番号 30 の操作数 2 は、INTCMP と見なして飛び先のまま
    const landing33File = path.join(O, `landing-33-${seqOut++}.exe`);
    fs.writeFileSync(landing33File, nsisInstaller([], {
      outsideOps: [() => [33, 3, 3, 3, 0, 0, 0], () => [30, 0, 0, 3, 0, 0, 0], () => [99, 0, 0, 0, 0, 0, 0]],
    }));
    const landing33Inst = new Installer(landing33File);
    let landing33;
    try {
      landing33 = landingSourcesOf(new Script(landing33Inst), 2);
    } finally {
      landing33Inst.close();
    }
    ok('landingSourcesOf: 番号 33 の操作数(値 2)は飛び先を作らず、番号 30 の操作数 2 は飛び先を作る', landing33, [{ n: 1, op: 30, operandIndex: 2, value: 2 }]);
    // outsideSectionGuest の戻り値 { guest, stop } を直接確かめる。導けない物は guest が null で、stop に止まった理由を持つ
    const guestOf = (outsideOps, n) => {
      const file = path.join(O, `g-${seqOut++}.exe`);
      fs.writeFileSync(file, nsisInstaller([], { outsideOps }));
      const inst = new Installer(file);
      try {
        return outsideSectionGuest(new Script(inst), n, 'install');
      } finally {
        inst.close();
      }
    };
    ok('outsideSectionGuest: 導けた宛先は { guest, stop: "" }(guest は $INSTDIR 配下の相対パス)', guestOf([setOut('$INSTDIR\\Data\\Func'), extract('x.wav')], 1), { guest: 'Data\\Func\\x.wav', stop: '' });
    ok('outsideSectionGuest: SetOutPath が無ければ { guest: null, stop: no-setoutpath }', guestOf([extract('x.wav')], 0), { guest: null, stop: 'no-setoutpath' });
    ok('outsideSectionGuest: 代入の無い登録変数は { guest: null, stop: no-assignment }', guestOf([setOut('$INSTDIR\\Data\\Func'), extract('$0')], 1), { guest: null, stop: 'no-assignment' });
    ok('outsideSectionGuest: 代入の値が $_OUTDIR を指せば { guest: null, stop: underscore-outdir }', guestOf([setOut('$INSTDIR\\Data\\Func'), assign(0, '$_OUTDIR\\x.dll'), extract('$0')], 2), { guest: null, stop: 'underscore-outdir' });
    ok('outsideSectionGuest: $INSTDIR\\Data の下の $OUTDIR\\Sub は Data\\Sub の下へ導く({ guest, stop: "" })', guestOf([setOut('$INSTDIR\\Data'), setOut('$OUTDIR\\Sub'), extract('x.wav')], 2), { guest: 'Data\\Sub\\x.wav', stop: '' });
    ok('outsideSectionGuest: 2 段の $OUTDIR の連鎖は Data\\A\\B へ導く({ guest, stop: "" })', guestOf([setOut('$INSTDIR\\Data'), setOut('$OUTDIR\\A'), setOut('$OUTDIR\\B'), extract('x.wav')], 3), { guest: 'Data\\A\\B\\x.wav', stop: '' });
    ok('(g) セクション外: 登録変数の代入(相対名)は、抽出の時点の SetOutPath の下に入る', outside([setOut('$INSTDIR\\Data\\Func'), assign(0, 'y.bin'), extract('$0')]), [
      ['placed-outside-section', '$0 -> Data\\Func\\y.bin'],
    ]);
    ok('(g) セクション外: 代入の値が $INSTDIR から始まれば絶対扱いで、$INSTDIR 配下の相対パスになる', outside([setOut('D:\\Elsewhere'), assign(0, '$INSTDIR\\Help\\g.txt'), extract('$0')]), [
      ['placed-outside-section', '$0 -> Help\\g.txt'],
    ]);
    ok('(g) 未知の命令(99)が SetOutPath と抽出の間にあれば、導けず残余のまま', outside([setOut('$INSTDIR\\Data\\Func'), unknown, extract('x.wav')]), [['outside-section', 'x.wav']]);
    ok('(g) SetOutPath が無ければ導けない', outside([extract('x.wav')]), [['outside-section', 'x.wav']]);
    ok('(g) 先行の SetOutPath が無い $OUTDIR 依存は導けない', outside([setOut('$OUTDIR\\Sub'), extract('x.wav')]), [['outside-section', 'x.wav']]);
    ok('(j) SetOutPath の先が $OUTDIR なら、その直前の SetOutPath の $OUTDIR で導く(連鎖の 1 段)', outside([setOut('$INSTDIR\\Data'), setOut('$OUTDIR\\Sub'), extract('x.wav')]), [
      ['placed-outside-section', 'x.wav -> Data\\Sub\\x.wav'],
    ]);
    ok('(j) SetOutPath の連鎖が 2 段(Data, A, B)なら、$INSTDIR 配下の Data\\A\\B へ導く', outside([setOut('$INSTDIR\\Data'), setOut('$OUTDIR\\A'), setOut('$OUTDIR\\B'), extract('x.wav')]), [
      ['placed-outside-section', 'x.wav -> Data\\A\\B\\x.wav'],
    ]);
    // (k) $_OUTDIR は直前の代入 Assign $_OUTDIR $OUTDIR で退避された $OUTDIR。その代入の時点の出力先で展開する。代入が追えない物は止める
    ok('(k) SetOutPath の先が $_OUTDIR なら、直前の代入 $_OUTDIR = $OUTDIR の時点の出力先(Data)へ導く(間に SetOutPath があっても)', outside([setOut('$INSTDIR\\Data'), assign(31, '$OUTDIR'), setOut('$INSTDIR\\Data\\Func'), setOut('$_OUTDIR\\Sub'), extract('x.wav')]), [
      ['placed-outside-section', 'x.wav -> Data\\Sub\\x.wav'],
    ]);
    ok('(k) $_OUTDIR の代入と SetOutPath の間に、分類しない番号(99)があれば、理由は unknown-opcode:99', stops([setOut('$INSTDIR\\Data'), assign(31, '$OUTDIR'), unknown, setOut('$_OUTDIR\\Sub'), extract('x.wav')]), ['unknown-opcode:99']);
    ok('(k) 代入と SetOutPath の間へ飛ぶ分岐があれば、$_OUTDIR の追跡は jump-target:3 で止まる', stops([(str, at) => [2, at + 4, 0, 0, 0, 0, 0], setOut('$INSTDIR\\Data'), assign(31, '$OUTDIR'), setOut('$_OUTDIR\\Sub'), extract('x.wav')]), ['jump-target:3']);
    ok('(k) 代入の値が $OUTDIR でなければ(ここでは $INSTDIR\\Data)、理由は underscore-outdir-value', stops([setOut('$INSTDIR\\Data\\Func'), assign(31, '$INSTDIR\\Data'), setOut('$_OUTDIR\\Sub'), extract('x.wav')]), ['underscore-outdir-value']);
    ok('(k) $_OUTDIR の連鎖が $INSTDIR の外(D:\\Elsewhere)を指せば outside-instdir', stops([setOut('D:\\Elsewhere'), assign(31, '$OUTDIR'), setOut('$_OUTDIR\\Sub'), extract('x.wav')]), ['outside-instdir']);
    ok('(k) $_OUTDIR の連鎖が $TEMP を指せば、$INSTDIR の外として落ちる(表には出さない)', stops([setOut('$TEMP'), assign(31, '$OUTDIR'), setOut('$_OUTDIR\\Sub'), extract('x.wav')]), ['outside-instdir']);
    ok('(k) $_OUTDIR の連鎖が .. で $INSTDIR の外へ出れば unsafe-segment', stops([setOut('$INSTDIR\\Data'), assign(31, '$OUTDIR'), setOut('$_OUTDIR\\..\\Evil'), extract('x.wav')]), ['unsafe-segment']);
    ok('(g) SetOutPath の先が $INSTDIR の外なら導けない。導出した宛先(full)は残余の target に残す', outside([setOut('D:\\Elsewhere'), extract('x.wav')]), [['outside-section', 'x.wav -> D:\\Elsewhere\\x.wav']]);
    ok('(g) SetOutPath が .. で $INSTDIR の外へ出れば導けない(パストラバーサル)', outside([setOut('$INSTDIR\\..\\Evil'), extract('x.wav')]), [['outside-section', 'x.wav']]);
    ok('(g) SetOutPath の段が . なら導けない', outside([setOut('$INSTDIR\\.\\Data'), extract('x.wav')]), [['outside-section', 'x.wav']]);
    ok('(g) 代入の相対名が .. で $INSTDIR の外へ出れば導けない', outside([setOut('$INSTDIR\\Data'), assign(0, '..\\..\\x.bin'), extract('$0')]), [['outside-section', '$0']]);
    ok('(g) 代入の値が $PLUGINSDIR 宛てなら導けない(インストーラ専用)。導いた値を target に残す(installTree の残余と同じ)', outside([setOut('$INSTDIR\\Data\\Func'), assign(0, '$PLUGINSDIR\\t.dll'), extract('$0')]), [
      ['outside-section', '$0 -> $PLUGINSDIR\\t.dll'],
    ]);
    ok('(g) セクション外: 文字どおりの $100 で始まる名前は未解決の変数ではなく、導ける(assertSafeGuest の字句境界と同じ)', outside([setOut('$INSTDIR\\Data\\Func'), extract('$100 Bill.wav')]), [
      ['placed-outside-section', '$100 Bill.wav -> Data\\Func\\$100 Bill.wav'],
    ]);
    ok('(g) セクション外: 導いた宛先に未解決の登録変数($R0)が残るなら導けない(表に出さず残余のまま)', outside([setOut('$INSTDIR\\Data\\$R0'), extract('x.wav')]), [
      ['outside-section', 'x.wav'],
    ]);
    ok('(g) セクション外: リテラルの $INSTDIR 宛ては、SetOutPath の先に関係なく $INSTDIR 配下の相対パスになる(二重の接頭辞を作らない)', outside([setOut('$INSTDIR\\Plugins'), extract('$INSTDIR\\Plugins\\x.dll')]), [
      ['placed-outside-section', '$INSTDIR\\Plugins\\x.dll -> Plugins\\x.dll'],
    ]);
    // (u) FL のユーザーデータ領域($DOCUMENTS・$APPDATA・$USERAPPDATA・$LOCALAPPDATA)の下の宛先は、導出した宛先を残して user-data(展開しない)。安全性検査は fail-closed のまま
    const userRows = (dir) => outsideRows([setOut(dir), extract('x.wav')]);
    ok('(u) user-data: $DOCUMENTS の下の宛先は user-data-outside-section。target は導出した宛先、stop は空', userRows('$DOCUMENTS\\FL\\Presets').map((r) => [r.reason, r.target, r.stop]), [
      ['user-data-outside-section', 'x.wav -> $DOCUMENTS\\FL\\Presets\\x.wav', ''],
    ]);
    ok('(u) user-data: $APPDATA・$USERAPPDATA・$LOCALAPPDATA の下も user-data-outside-section', ['$APPDATA\\FL', '$USERAPPDATA\\FL', '$LOCALAPPDATA\\FL'].map((d) => userRows(d)[0].reason), [
      'user-data-outside-section',
      'user-data-outside-section',
      'user-data-outside-section',
    ]);
    ok('(u) user-data: トークンの後に名前の字が続く $DOCUMENTSX は user-data ではない(outside-instdir)', stops([setOut('$DOCUMENTSX\\FL'), extract('x.wav')]), ['outside-instdir']);
    ok('(u) user-data: 段が .. なら unsafe-segment(fail-closed)', stops([setOut('$DOCUMENTS\\..\\Evil'), extract('x.wav')]), ['unsafe-segment']);
    ok('(u) user-data: 段が . なら unsafe-segment', stops([setOut('$APPDATA\\.\\FL'), extract('x.wav')]), ['unsafe-segment']);
    ok('(u) user-data: 段が空なら unsafe-segment', stops([setOut('$APPDATA\\\\FL'), extract('x.wav')]), ['unsafe-segment']);
    ok('(u) user-data: 導いた宛先に ":" が入れば unsafe-guest(assertSafeGuest。ユーザーデータの段)', stops([setOut('$DOCUMENTS\\Data:Evil'), extract('x.wav')]), ['unsafe-guest']);
    ok('(u) user-data: 導いた宛先に未解決の登録変数($R0)が残れば unsafe-guest', stops([setOut('$DOCUMENTS\\$R0'), extract('x.wav')]), ['unsafe-guest']);
    ok('(u) user-data: $TEMP・$PLUGINSDIR・$WINDIR は対象外で、outside-instdir のまま(導出した宛先は残す)', [
      outsideRows([setOut('$WINDIR\\Fonts'), extract('x.wav')]).map((r) => [r.reason, r.stop, r.target]),
      outsideRows([setOut('$PLUGINSDIR\\Fonts'), extract('x.wav')]).map((r) => [r.reason, r.stop, r.target]),
    ], [
      [['outside-section', 'outside-instdir', 'x.wav -> $WINDIR\\Fonts\\x.wav']],
      [['outside-section', 'outside-instdir', 'x.wav -> $PLUGINSDIR\\Fonts\\x.wav']],
    ]);
    ok('(u) 分類: user-data-outside-section は user-data-fl-payload(guest は空。展開しない)', m.classifyResiduals(userRows('$DOCUMENTS\\FL\\Presets'), []).map((r) => [r.class, r.guest, r.target]), [
      ['user-data-fl-payload', '', '$DOCUMENTS\\FL\\Presets\\x.wav'],
    ]);
    ok('(u) 分類: $WINDIR 宛ての outside-instdir は導けないので unplaced-fl-payload のまま(黙って捨てない)', m.classifyResiduals(outsideRows([setOut('$WINDIR\\Fonts'), extract('x.wav')]), []).map((r) => r.class), ['unplaced-fl-payload']);
    ok('(u) 分類: $PLUGINSDIR 宛ては、導出した宛先の $PLUGINSDIR から installer-only', m.classifyResiduals(outsideRows([setOut('$PLUGINSDIR\\Fonts'), extract('x.wav')]), []).map((r) => r.class), ['installer-only']);
    const userOs = userRows('$DOCUMENTS\\FL\\Presets').map((r) => ({ ...r, sha256: 'a'.repeat(64) }));
    ok('(u) 分類: OS 用の sha256 は user-data でも installer-or-os-only(表にも入らない)', m.classifyResiduals(userOs, [], new Map([['a'.repeat(64), 'synthetic-os-only']])).map((r) => r.class), ['installer-or-os-only']);
    const jumpInto = (str, at) => [2, at + 3, 0, 0, 0, 0, 0];
    ok('(g) SetOutPath と抽出の間へ飛ぶ分岐(番号 2 の飛び先が抽出の位置)があれば導けない', outside([jumpInto, setOut('$INSTDIR\\Data\\Func'), extract('x.wav')]), [
      ['outside-section', 'x.wav'],
    ]);
    // (a) 1-based のジャンプ(spec/nsis-source-evidence.tsv 用途 1): 操作数 v の飛び先は命令 v - 1。実インストーラの 59490(操作数 59493)は 59491 を飛び越えて代入 59492 に着地する
    const scriptOf = (ops) => {
      const file = path.join(O, `s-${seqOut++}.exe`);
      fs.writeFileSync(file, nsisInstaller([], { outsideOps: ops }));
      const inst = new Installer(file);
      try {
        return new Script(inst);
      } finally {
        inst.close();
      }
    };
    const onePass = [() => [30, 0, 0, 3, 0, 0, 0], () => [3, 0, 0, 0, 0, 0, 0], assign(0, '$TEMP\\FLMobileAd.bmp'), extract('$0')];
    const onePassSc = scriptOf(onePass);
    ok('(a) 1-based: 操作数 3 の分岐は命令 2(代入)へ着地する。命令 3(抽出)へは着地しない', [landingSourcesOf(onePassSc, 2), landingSourcesOf(onePassSc, 3)], [
      [{ n: 0, op: 30, operandIndex: 2, value: 2 }],
      [],
    ]);
    ok('(a) 1-based: 代入(命令 2)へ着地する分岐を越えた抽出(命令 3)は、$TEMP 宛てとして stop が temp-or-pluginsdir、分類は installer-only', [
      outsideRows(onePass).map((r) => [r.reason, r.stop, r.target]),
      m.classifyResiduals(outsideRows(onePass), []).map((r) => r.class),
    ], [[['outside-section', 'temp-or-pluginsdir', '$0 -> $TEMP\\FLMobileAd.bmp']], ['installer-only']]);
    ok('(a) 1-based: 操作数 4 の分岐は命令 3(抽出そのもの)へ着地し、代入と抽出の間なので jump-target:3 で止まる(fail-closed)', outsideRows([() => [30, 0, 0, 4, 0, 0, 0], ...onePass.slice(1)]).map((r) => [r.stop, r.source]), [
      ['jump-target:3', '0:30:2=3'],
    ]);
    // (b) 登録変数で指す FL の共有 User Data(DirectWave・FPC・Harmor・Loops)は user-data-fl-payload。許可リストの外と、危険な段は残余のまま止める
    const regRows = (dir) => outsideRows([setOut(dir), extract('x.dat')]);
    ok('(b) 登録変数($0・$1・$R0・$9)の下の DirectWave・FPC・Harmor・Loops は user-data-outside-section。target は導出した宛先、stop は空', [
      regRows('$0\\DirectWave\\Orchestral\\Strings').map((r) => [r.reason, r.target, r.stop]),
      ['$0\\FPC', '$1\\Harmor', '$R0\\Loops', '$9\\DirectWave'].map((d) => regRows(d)[0].reason),
    ], [
      [['user-data-outside-section', 'x.dat -> $0\\DirectWave\\Orchestral\\Strings\\x.dat', '']],
      ['user-data-outside-section', 'user-data-outside-section', 'user-data-outside-section', 'user-data-outside-section'],
    ]);
    ok('(b) 分類: 登録変数の下の FL 共有 User Data は user-data-fl-payload(guest は空。展開しない)', m.classifyResiduals(regRows('$0\\FPC'), []).map((r) => [r.class, r.guest]), [['user-data-fl-payload', '']]);
    ok('(b) 許可リストの外(Unknown・DirectWavex)の登録変数の下は outside-instdir のまま、分類は unplaced-fl-payload', ['$0\\Unknown', '$0\\DirectWavex'].map((d) => {
      const [r] = regRows(d);
      return [r.reason, r.stop, m.classifyResiduals([r], [])[0].class];
    }), [
      ['outside-section', 'outside-instdir', 'unplaced-fl-payload'],
      ['outside-section', 'outside-instdir', 'unplaced-fl-payload'],
    ]);
    ok('(b) 登録変数の下の段が .. なら unsafe-segment、未解決の $R1 が残れば unsafe-guest(いずれも user-data にしない)', [regRows('$0\\DirectWave\\..\\evil')[0].stop, regRows('$0\\DirectWave\\$R1\\foo')[0].stop], ['unsafe-segment', 'unsafe-guest']);
    ok('(h) 導いた宛先が伏せ字の対象の名前(Image-Line)を含めば導けない(残余表と表の guest を一致させるため)', outside([setOut('$INSTDIR\\Image-Line\\Data'), extract('x.wav')]), [
      ['outside-section', 'x.wav'],
    ]);
    // 導けた宛先の中身が OS 用(osOnly)なら、展開せず(placed に入れず)残余のまま。分類は installer-or-os-only(OS 用の判定が優先)
    const osData = Buffer.from('os-only payload');
    const osFile = path.join(O, 'os-only-placed.exe');
    fs.writeFileSync(osFile, nsisInstaller([{ dir: 'Data', name: 'Dummy.bin', data: osData }], { outsideOps: [setOut('$INSTDIR\\Data\\Func'), extract('x.wav')] }));
    const osInst = new Installer(osFile);
    try {
      const sc = new Script(osInst);
      const readOs = (off) => streamFile(osInst, sc.info.dataStart, off);
      const included = m.inspectInstallTree(sc, 'install').includedEntryNums;
      const osSet = new Map([[sha256(osData), 'synthetic-os-only']]);
      ok('(h) 導けた宛先: 読み(read)が無いか、OS 用の集合が空なら placed-fl-payload として展開する', [
        m.inspectPlacedOutside(sc, included, 'install').placedNums.size,
        m.inspectPlacedOutside(sc, included, 'install', readOs, new Map()).placedNums.size,
      ], [1, 1]);
      ok('(h) 導けた宛先でも、中身が OS 用なら placed に入れず、展開もしない(inspectPlacedOutside)', [
        m.inspectPlacedOutside(sc, included, 'install', readOs, osSet).placedNums.size,
        m.inspectPlacedOutside(sc, included, 'install', readOs, osSet).entries.length,
      ], [0, 0]);
      const osRows = m.collectResidualExtracts(sc, included, readOs, osSet);
      ok('(h) OS 用の導けた宛先は残余の reason が outside-section のまま(placed-outside-section の行にしない)。stop は os-only', osRows.map((r) => [r.reason, r.target, r.stop]), [
        ['outside-section', 'x.wav', 'os-only'],
      ]);
      ok('(h) OS 用の導けた宛先の残余は installer-or-os-only に分類する(表には入らない)', m.classifyResiduals(osRows, [], osSet).map((r) => r.class), ['installer-or-os-only']);
      const plainRows = m.collectResidualExtracts(sc, included, readOs, new Map());
      ok('(h) 対照: OS 用でなければ同じ残余は placed-outside-section で、分類は placed-fl-payload', [
        plainRows.map((r) => r.reason),
        m.classifyResiduals(plainRows, [], new Map()).map((r) => r.class),
      ], [['placed-outside-section'], ['placed-fl-payload']]);
    } finally {
      osInst.close();
    }
    const litFile = path.join(O, 'literal-instdir.exe');
    fs.writeFileSync(litFile, nsisInstaller([{ dir: '', name: '$INSTDIR\\Plugins\\x.dll', data: Buffer.from('lit') }]));
    const litInst = new Installer(litFile);
    try {
      ok('(g) installTree: リテラルの $INSTDIR 宛ては、$INSTDIR 配下の相対パスになる(二重の接頭辞を作らない)', m.inspectInstallTree(new Script(litInst), 'install').entries.map(([guest]) => guest), ['Plugins\\x.dll']);
    } finally {
      litInst.close();
    }
  } finally {
    fs.rmSync(O, { recursive: true, force: true });
  }
}

// 9. 全 OP_EXTRACTFILE の照合(assertExtractPartition: 命令番号で、展開か残余のどちらか 1 回ずつ)と、同じ guest を 2 命令が抽出するインストーラの --all → --classify-residuals
{
  const { Installer } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
  const { Script } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
  const P = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-part-'));
  try {
    const twoFile = path.join(P, 'two.exe');
    fs.writeFileSync(twoFile, nsisInstaller([
      { dir: 'Data', name: 'a.dat', data: Buffer.from('a') },
      { dir: 'Data', name: 'b.dat', data: Buffer.from('b') },
    ]));
    const reader = new Installer(twoFile);
    try {
      const sc = new Script(reader);
      const ext = [...sc.words.keys()].filter((n) => sc.words[n][0] === 20);
      const verdict = (w, u) => {
        try {
          m.assertExtractPartition(sc, w, u);
          return 'accepted';
        } catch {
          return 'threw';
        }
      };
      ok('assertExtractPartition: 全 OP_EXTRACTFILE(命令 1 と 3)を展開と残余に 1 回ずつ数えれば通る', [ext, verdict([1], [3]), verdict([], [1, 3])], [[1, 3], 'accepted', 'accepted']);
      ok('assertExtractPartition: 抜けた命令(3 が展開にも残余にも無い)があれば落ちる', verdict([1], []), 'threw');
      ok('assertExtractPartition: 展開と残余の両方に入った命令があれば落ちる(二重に数えた)', verdict([1, 3], [3]), 'threw');
      ok('assertExtractPartition: OP_EXTRACTFILE でない命令(0 は SetOutPath)が入れば落ちる', verdict([0], [1, 3]), 'threw');
      ok('assertExtractPartition: 番号が範囲外(存在しない命令)が入れば落ちる', verdict([1], [3, 999]), 'threw');
    } finally {
      reader.close();
    }

    // 同じ guest(節 0 の Shared\a.dll と節 1 の shared\A.dll)を 2 命令が抽出する。内容は同じ。表の guest は 1 件、命令は 2 件
    const dupInst = path.join(P, 'dup.exe');
    fs.writeFileSync(dupInst, nsisInstaller([{ dir: 'Shared', name: 'a.dll', data: Buffer.from('root') }], {
      extraSections: [[{ dir: 'shared', name: 'A.dll', data: Buffer.from('root') }]],
    }));
    const dupOut = path.join(P, 'dup-out');
    const dupRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/installer-extract.mjs'), dupInst, dupOut, '--all'], { encoding: 'utf8' });
    ok('--all: 同じ guest を 2 命令が抽出し、内容が同じなら終了コード 0 で書く', dupRun.status, 0);
    ok('EXTRACTS.tsv: 展開した命令数は畳む前の 2 件(表の guest は 1 件)', fs.readFileSync(path.join(dupOut, 'EXTRACTS.tsv'), 'utf8'), 'written\n2\n');
    const dupClasses = path.join(P, 'dup-classes.tsv');
    const dupCls = spawnSync(process.execPath, [TOOL, '--classify-residuals', dupOut, dupClasses], { encoding: 'utf8' });
    ok('--classify-residuals: 同じ guest を 2 命令が抽出する正当なインストーラの後でも、照合が通り終了コード 0 で残余表を書く', [dupCls.status, fs.existsSync(dupClasses)], [0, true]);
    ok('--from-dir: EXTRACTS.tsv を含む --all の出力を、予約済みとして除き、表として読める(終了コード 0)', spawnSync(process.execPath, [TOOL, '--from-dir', dupOut, path.join(P, 'from-dup.tsv')], { encoding: 'utf8' }).status, 0);

    fs.writeFileSync(path.join(dupOut, 'EXTRACTS.tsv'), 'written\n1\n');
    const shortClasses = path.join(P, 'short-classes.tsv');
    const shortCls = spawnSync(process.execPath, [TOOL, '--classify-residuals', dupOut, shortClasses], { encoding: 'utf8' });
    ok('--classify-residuals: 展開した命令数が全 OP_EXTRACTFILE と合わなければ(EXTRACTS.tsv を 1 に改ざん)終了コード 1 で表を書かない', [shortCls.status, fs.existsSync(shortClasses)], [1, false]);

    fs.rmSync(path.join(dupOut, 'EXTRACTS.tsv'));
    const noExtracts = spawnSync(process.execPath, [TOOL, '--classify-residuals', dupOut, path.join(P, 'none-classes.tsv')], { encoding: 'utf8' });
    ok('--classify-residuals: EXTRACTS.tsv が無ければ、終了コード 0 以外で表を書かない', [noExtracts.status !== 0, fs.existsSync(path.join(P, 'none-classes.tsv'))], [true, false]);

    ok('RESERVED_TOP_NAMES: EXTRACTS.tsv も予約済み(--from-dir の走査で除く。展開した物と衝突しない)', m.RESERVED_TOP_NAMES.has('extracts.tsv'), true);
  } finally {
    fs.rmSync(P, { recursive: true, force: true });
  }
}

// 10. コミット済みの実物の表(タブ区切り。# の行は方針のコメント)。見出し・行を読んで検査する
function readCommittedTsv(rel) {
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#'));
  const [head, ...body] = lines.map((l) => l.split('\t'));
  return { line: head.join('\t'), rows: body.map((cols) => Object.fromEntries(head.map((k, i) => [k, cols[i] ?? '']))) };
}
const inv = readCommittedTsv('inputs/installer-files.tsv');
const res = readCommittedTsv('inputs/installer-residuals.tsv');
const RESIDUAL_COLUMNS = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256', 'class', 'guest', 'evidence', 'window'];
{
  ok('inputs/installer-files.tsv: 見出しは guest・bytes・sha256・kind・imports', inv.line, 'guest\tbytes\tsha256\tkind\timports');
  ok('inputs/installer-residuals.tsv: 見出しは分類の 11 列', res.line, RESIDUAL_COLUMNS.join('\t'));
  ok('照合: 展開 27,401 件 + 残余 173 件 = 全 OP_EXTRACTFILE 27,574 件(fail-closed)', [inv.rows.length, res.rows.length, inv.rows.length + res.rows.length], [27401, 173, 27574]);

  const classCounts = m.RESIDUAL_CLASSES.map((c) => [c, res.rows.filter((r) => r.class === c).length]);
  ok('残余: 分類の件数は installer-only 151・in-tree 2・installer-or-os-only 5・placed 0・user-data 15・unplaced 0', classCounts, [
    ['installer-only', 151],
    ['in-tree', 2],
    ['installer-or-os-only', 5],
    ['placed-fl-payload', 0],
    ['user-data-fl-payload', 15],
    ['unplaced-fl-payload', 0],
  ]);
  const entriesOf = (cls) => res.rows.filter((r) => r.class === cls).map((r) => Number(r.entry));
  ok('残余: 未配置(unplaced-fl-payload)は 0 件', entriesOf('unplaced-fl-payload'), []);
  ok('残余: ユーザーデータは 412・416〜436 の偶数・440・444・448 の 15 件', entriesOf('user-data-fl-payload'), [412, 416, 418, 420, 422, 424, 426, 428, 430, 432, 434, 436, 440, 444, 448]);
  ok('残余: entry 59493 は $TEMP 宛ての installer-only', res.rows.filter((r) => r.entry === '59493').map((r) => [r.class, r.target]), [['installer-only', '$TEMP\\FLMobileAd.bmp']]);
  ok('残余: Windows 専用の物(installer-or-os-only)は 24・26・28・30・58 の 5 件', entriesOf('installer-or-os-only'), [24, 26, 28, 30, 58]);
  ok('残余: entry は重複しない', new Set(res.rows.map((r) => r.entry)).size, res.rows.length);

  const unresolvedGuests = inv.rows.filter((r) => !tokenFree(r.guest)).map((r) => r.guest);
  ok('展開表: 全行のゲストパスに未解決の NSIS トークン($0・$R0・$v<n>・$SH(...)・$LANG(...))が 0 件', unresolvedGuests, []);
  const badMeta = inv.rows.filter((r) => !/^(?:0|[1-9][0-9]*)$/.test(r.bytes) || !/^[0-9a-f]{64}$/.test(r.sha256) || r.kind !== m.kindOf(r.guest)).map((r) => r.guest);
  ok('展開表: 全行で bytes は 10 進数、sha256 は 64 桁の小文字 16 進数、kind は拡張子と一致する', badMeta, []);
  const noImports = inv.rows.filter((r) => (r.kind === 'dll' || r.kind === 'exe') && r.imports === '').map((r) => r.guest);
  ok('展開表: dll・exe の行は imports を持つ(例外は import の名前が取れない Shared\\Python\\python3.dll の 1 件だけ)', noImports, ['Shared\\Python\\python3.dll']);

  const reClass = m.classifyResiduals(res.rows.map((r) => ({ entry: r.entry, location: r.location, reason: r.reason, target: r.target, offset: r.offset, bytes: r.bytes, sha256: r.sha256, window: r.window })), inv.rows);
  ok('残余: 再分類の件数は表の行数と同じ', reClass.length, res.rows.length);
  const drift = reClass.flatMap((r, i) => (JSON.stringify(RESIDUAL_COLUMNS.map((k) => r[k] ?? '')) === JSON.stringify(RESIDUAL_COLUMNS.map((k) => res.rows[i][k])) ? [] : [res.rows[i].entry]));
  ok('残余: コミット済みの表は classifyResiduals の再分類と全行一致する(ドリフト 0 件)', drift, []);
}

function tokenFree(guest) {
  try {
    m.assertSafeGuest(guest, 'installer-files');
    return true;
  } catch {
    return false;
  }
}

process.exitCode = failed ? 1 : 0;
