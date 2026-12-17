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
  ['$v40', 40],
]);
const NSIS_TOKEN_RE = /(\$(?:INSTDIR|TEMP|PLUGINSDIR|R[0-9]|[0-9]|v40)(?![0-9A-Za-z_]))/g;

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
    entries.push([11, str(outPath), 1, 0, 0, 0, 0]);
    if (f.assignVar) entries.push([27, f.assignVar[0], str(f.assignVar[1]), 0, 0, 0, 0]);
    if (f.betweenOps) for (const op of f.betweenOps) entries.push(op);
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

  // $TEMPLATES(永続フォルダ)宛てを、$TEMP と誤認して黙って捨てず、未解決の NSIS 変数として fail-closed で落とす
  const tplInst = path.join(T, 'templates.exe');
  const tplOut = path.join(T, 'templates.tsv');
  fs.writeFileSync(tplInst, nsisInstaller([{ dir: '', name: '$TEMPLATES\\x.flp', data: Buffer.from('tpl') }]));
  const tplRun = spawnSync(process.execPath, [TOOL, tplInst, tplOut], { encoding: 'utf8' });
  ok('CLI: $TEMPLATES 宛てのファイルは非 0 終了し出力を作らない(インストーラ専用として捨てない)', [tplRun.status !== 0, fs.existsSync(tplOut)], [true, false]);
  // 歩行(installTree)自体が、レジスタで始まる未解決の宛先($0\x.bin)を Section 0 の $INSTDIR 配下として返さず、残余へ回す
  {
    const { Installer } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script, installTree } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const regInst = path.join(T, 'register-prefix.exe');
    fs.writeFileSync(regInst, nsisInstaller([
      { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
      { dir: '', name: '$0\\x.bin', data: Buffer.from('register prefix') },
    ]));
    const inst = new Installer(regInst);
    try {
      ok('installTree: レジスタで始まる未解決の宛先($0\\x.bin)は歩行の結果に出ない', installTree(new Script(inst), 'install').map(([, p]) => p), ['install\\Program.exe']);
    } finally {
      inst.close();
    }
  }
  // 歩行(installTree)は、宛先の途中に残る NSIS 変数トークン($v40 = 利用者変数)も $INSTDIR 配下として返さない(フェイルオープンにしない)
  {
    const { Installer } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script, installTree } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const varInst = path.join(T, 'user-variable-token.exe');
    fs.writeFileSync(varInst, nsisInstaller([
      { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
      { outPath: '$INSTDIR\\Data\\$v40', name: 'x.dll', data: Buffer.from('user variable') },
      { outPath: '$INSTDIR\\Data\\Ok', name: 'y.dll', data: Buffer.from('plain') },
    ]));
    const inst = new Installer(varInst);
    try {
      ok('installTree: 宛先の途中に残る $v40 は歩行の結果に出ない(通常の宛先は出る)', installTree(new Script(inst), 'install').map(([, p]) => p), ['install\\Program.exe', 'install\\Data\\Ok\\y.dll']);
    } finally {
      inst.close();
    }
  }
  // 歩行(installTree)自体が、StrCpy で決まる裸のレジスタの宛先を解決して返す(呼び出し元が $0 の宛先を受け取らない)。$INSTDIR 宛てはそのまま、相対は現在の $OUTDIR の下
  {
    const { Installer } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script, installTree } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const resInst = path.join(T, 'register-resolved.exe');
    fs.writeFileSync(resInst, nsisInstaller([
      { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
      { dir: 'Data\\Resolved', name: '$0', assignVar: [0, 'resolved.bin'], data: Buffer.from('resolved payload') },
      { dir: '', name: '$R0', assignVar: [10, '$INSTDIR\\Help\\guide.txt'], data: Buffer.from('help text') },
    ]));
    const inst = new Installer(resInst);
    try {
      ok('installTree: StrCpy で決まる裸のレジスタは解決した宛先を返す($0 を含まない)', installTree(new Script(inst), 'install').map(([, p]) => p), ['install\\Program.exe', 'install\\Data\\Resolved\\resolved.bin', 'install\\Help\\guide.txt']);
    } finally {
      inst.close();
    }
  }
  // StrCpy の源が $OUTDIR で始まる裸のレジスタは、直接の宛先 $OUTDIR\x と同じく解決する(源を先に判定して捨てない)
  {
    const { Installer } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script, installTree } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const outdirInst = path.join(T, 'register-outdir-source.exe');
    fs.writeFileSync(outdirInst, nsisInstaller([
      { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
      { dir: 'Data\\Ovr', name: '$0', assignVar: [0, '$OUTDIR\\x.bin'], data: Buffer.from('outdir source') },
      { dir: 'Data\\Ovr', name: '$OUTDIR\\y.bin', data: Buffer.from('direct outdir') },
    ]));
    const inst = new Installer(outdirInst);
    try {
      ok('installTree: StrCpy の源が $OUTDIR\\ で始まる裸のレジスタは、直接の $OUTDIR\\ 宛てと同じく解決する', installTree(new Script(inst), 'install').map(([, p]) => p), ['install\\Program.exe', 'install\\Data\\Ovr\\x.bin', 'install\\Data\\Ovr\\y.bin']);
    } finally {
      inst.close();
    }
  }
  // 直前に StrCpy の無い裸のレジスタ($0)は、歩行の結果に $0 を含む宛先として出さず、残余(section0-non-instdir)として数える
  {
    const { Installer, streamFile } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script, installTree } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const bareInst = path.join(T, 'bare-register.exe');
    fs.writeFileSync(bareInst, nsisInstaller([
      { dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) },
      { dir: '', name: '$0', data: Buffer.from('bare register') },
    ]));
    const bareRead = new Installer(bareInst);
    try {
      const sc = new Script(bareRead);
      ok('installTree: 直前に StrCpy の無い裸の $0 は歩行の結果に出ない', installTree(sc, 'install').map(([, p]) => p), ['install\\Program.exe']);
      const { includedEntryNums, skippedTargets } = m.inspectInstallTree(sc, 'install');
      const residuals = m.collectResidualExtracts(sc, includedEntryNums, skippedTargets, (off) => streamFile(bareRead, sc.info.dataStart, off));
      ok('裸の $0 は残余に回り、宛先に $0 を含む guest を作らない', residuals.map((r) => [r.location, r.reason, r.target]), [['section:0', 'section0-non-instdir', '$0']]);
    } finally {
      bareRead.close();
    }
  }
  {
    const { Installer, streamFile } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
    const { Script } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
    const tplRead = new Installer(tplInst);
    try {
      const sc = new Script(tplRead);
      const { entries, includedEntryNums, skippedTargets } = m.inspectInstallTree(sc, 'install');
      const residuals = m.collectResidualExtracts(sc, includedEntryNums, skippedTargets, (off) => streamFile(tplRead, sc.info.dataStart, off));
      ok('$TEMPLATES 宛ては $INSTDIR の行にならず、残余(section0-non-instdir)として数える(抽出は例外で止まらない)', [entries.length, residuals.map((r) => r.reason)], [0, ['section0-non-instdir']]);
    } finally {
      tplRead.close();
    }
  }

  // 分類表のないインストーラで、$PLUGINSDIR・$TEMP 以外の残余(Section 0 外の FL 資産)があれば、表を書かず非 0 終了する
  const unclassInst = path.join(T, 'unclassified.exe');
  const unclassOut = path.join(T, 'unclassified.tsv');
  fs.writeFileSync(unclassInst, nsisInstaller(FILES, { outsideOps: [(str) => [20, 1, str('ILWASAPI2ASIO.dll'), 0, 0, 0, 0]] }));
  const unclassRun = spawnSync(process.execPath, [TOOL, unclassInst, unclassOut], { encoding: 'utf8' });
  ok('CLI: 分類表のないインストーラの未分類の残余は fail-closed で非 0 終了し出力を作らない', [unclassRun.status !== 0, fs.existsSync(unclassOut)], [true, false]);

  // --from-dir: tools/installer-extract.mjs --all の出力から、buildInventoryFromDir は直接モードと 1 バイト違いなく同じ表になる
  const extDir = path.join(T, 'extracted');
  const extRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/installer-extract.mjs'), inst, extDir, '--all'], { encoding: 'utf8' });
  ok('CLI --from-dir 前提: installer-extract --all が終了コード 0', extRun.status, 0);
  ok('buildInventoryFromDir: installer-extract --all の出力から直接モードと 1 バイト違いなく同じ表になる', m.tsv(m.buildInventoryFromDir(extDir)), text);
  const fromDirOut = path.join(T, 'from-dir.tsv');
  const fromDirRun = spawnSync(process.execPath, [TOOL, '--from-dir', extDir, fromDirOut], { encoding: 'utf8' });
  ok('CLI --from-dir: 直接実行と完全に同一の TSV を書く(非 FL の集合は直接モードと同じ規則)', [fromDirRun.status, fs.readFileSync(fromDirOut, 'utf8') === text], [0, true]);

  // --from-dir: 分類表のない集合に未分類の残余(宛先が $PLUGINSDIR・$TEMP 以外)があれば、CLI は終了コード 1 で拒否し表を書かない
  const unclassDir = path.join(T, 'from-dir-unclassified');
  fs.cpSync(extDir, unclassDir, { recursive: true });
  fs.appendFileSync(path.join(unclassDir, 'RESIDUALS.tsv'), `99\toutside-section\tnon-section0-extract\tILWASAPI2ASIO.dll\t0\t3\t${sha256(Buffer.from('abc'))}\n`);
  const unclassDirOut = path.join(T, 'from-dir-unclassified.tsv');
  const unclassDirRun = spawnSync(process.execPath, [TOOL, '--from-dir', unclassDir, unclassDirOut], { encoding: 'utf8' });
  ok('CLI --from-dir: 分類表のない集合の未分類の残余は終了コード 1 で拒否し表を書かない', [unclassDirRun.status, fs.existsSync(unclassDirOut)], [1, false]);

  // buildInventoryFromDir の fail-closed 検証（MANIFEST 欠落・余分ファイル・欠落ファイル・sha256 不一致・symlink）
  const expectFromDirFail = (label, dirPath) => {
    let refused = false;
    try {
      m.buildInventoryFromDir(dirPath);
    } catch {
      refused = true;
    }
    ok(`buildInventoryFromDir (${label}): 拒否する`, refused, true);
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

  const expectGateFail = (label, dirPath) => {
    let refused = false;
    try {
      m.gateFromDirResiduals(dirPath);
    } catch {
      refused = true;
    }
    ok(`gateFromDirResiduals (${label}): 拒否する`, refused, true);
  };
  const noResidualsDir = path.join(T, 'no-residuals');
  fs.cpSync(extDir, noResidualsDir, { recursive: true });
  fs.rmSync(path.join(noResidualsDir, 'RESIDUALS.tsv'));
  expectGateFail('RESIDUALS 欠落', noResidualsDir);

  const unclassifiedDir = path.join(T, 'unclassified-residuals');
  fs.cpSync(extDir, unclassifiedDir, { recursive: true });
  fs.appendFileSync(path.join(unclassifiedDir, 'RESIDUALS.tsv'), ['99', 'outside-section', 'non-section0-extract', 'ILWASAPI2ASIO.dll', '0', '3', sha256(Buffer.from('abc'))].join('\t') + '\n');
  expectGateFail('未分類の残余', unclassifiedDir);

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
        extraSections: [[{ outPath: 'C:\\Program Files\\Image-Line\\ASIO', name: 'C:\\Program Files\\Image-Line\\ASIO\\asio.dll', data: Buffer.from('asio') }]],
        outsideOps: [() => [99, 0, 0, 0, 0, 0, 0]],
      },
    ),
  );
  const { Installer, streamFile } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
  const { Script } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
  const resInst = new Installer(resInstPath);
  try {
    const sc = new Script(resInst);
    const { includedEntryNums, skippedTargets } = m.inspectInstallTree(sc, 'install');
    const residuals = m.collectResidualExtracts(sc, includedEntryNums, skippedTargets, (off) => streamFile(resInst, sc.info.dataStart, off));
    ok(
      'collectResidualExtracts: すべての未展開 OP_EXTRACTFILE を分類・bytes・sha256 付きで機械列挙する',
      residuals.map((r) => [r.location, r.reason, r.bytes, r.sha256]),
      [
        ['section:0', 'section0-temp-or-pluginsdir', '3', sha256(Buffer.from('tmp'))],
        ['section:0', 'section0-temp-or-pluginsdir', '3', sha256(Buffer.from('hlp'))],
        ['section:0', 'section0-non-instdir', '2', sha256(Buffer.from('sh'))],
        ['section:1', 'non-section0-extract', '4', sha256(Buffer.from('asio'))],
      ],
    );
    const rText = m.residualsTsv(residuals);
    ok('residualsTsv: 7 列見出しで会社名や Program Files を伏せている', [rText.split('\n')[0], /Image-Line|Program Files/.test(rText)], ['entry\tlocation\treason\ttarget\toffset\tbytes\tsha256', false]);
    ok('residualsTsv: 解決済み $0 -> $TEMP と非 section0 対象を記録する', [
      rText.includes('$0 -> $TEMP\\bootstrap.exe'),
      rText.includes('<progfiles>\\<vendor>\\ASIO\\asio.dll'),
    ], [true, true]);
    ok('formatOpcodeHistogram: 全スクリプト命令の生 opcode 番号ヒストグラムを返す', m.formatOpcodeHistogram(sc), '11:5,20:5,27:1,99:2');
  } finally {
    resInst.close();
  }

  // 宛先は書かない: Section 0 外の宛先は呼び出しと飛び先に依る。線形に読んだ直前の SetOutPath を宛先とみなさない
  const destInstPath = path.join(T, 'dest.exe');
  fs.writeFileSync(
    destInstPath,
    nsisInstaller([{ dir: '', name: 'Program.exe', data: fakePe(['msvcrt.dll']) }], {
      outsideOps: [
        (str) => [11, str('$INSTDIR\\ASIO'), 1, 0, 0, 0, 0],
        (str) => [20, 1, str('ILWASAPI2ASIO.dll'), 0, 0, 0, 0],
        (str) => [11, str('$SYSDIR'), 1, 0, 0, 0, 0],
        (str) => [20, 1, str('uninstall.exe'), 0, 0, 0, 0],
        (str) => [20, 1, str('$0'), 0, 0, 0, 0],
      ],
    }),
  );
  const destInst = new Installer(destInstPath);
  try {
    const sc = new Script(destInst);
    const { includedEntryNums, skippedTargets } = m.inspectInstallTree(sc, 'install');
    const residuals = m.collectResidualExtracts(sc, includedEntryNums, skippedTargets, (off) => streamFile(destInst, sc.info.dataStart, off));
    ok('collectResidualExtracts: 行は宛先の列を持たない(候補の宛先を推測しない)', residuals.map((r) => [r.target, Object.keys(r).join(',')]), [
      ['ILWASAPI2ASIO.dll', 'entry,location,reason,target,offset,bytes,sha256'],
      ['uninstall.exe', 'entry,location,reason,target,offset,bytes,sha256'],
      ['$0', 'entry,location,reason,target,offset,bytes,sha256'],
    ]);
  } finally {
    destInst.close();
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

// 4. buildInventory(依存の注入): 全行を読み、同じ guest は後の物、入力の順に依らない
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

// 残余の分類表(RESIDUALS.tsv の写し)。ハッシュ固定: 内容を変えたら、分類をレビューし直してから下の値を更新する
const RESIDUALS_TSV = path.join(ROOT, 'inputs/installer-residuals.tsv');
const RESIDUALS_REVIEWED_SHA256 = 'ceb5edaef6fe68d0fd1df9f5d9122e939e077f781a59c9e457811901400bb563';
const residualsText = fs.readFileSync(RESIDUALS_TSV, 'utf8');
ok('残余の分類表: 内容はレビュー済みのハッシュと一致する', sha256(Buffer.from(residualsText)), RESIDUALS_REVIEWED_SHA256);
ok('残余の分類表: 173 件すべてに既知の分類があり、未分類・欠落が 0(宛先が確定した placed 11 件、未同梱の open は 10 件・2083410 B)', m.checkResidualClasses(residualsText), {
  rows: 173,
  counts: { 'installer-only': 148, 'in-tree': 4, 'placed-fl-payload': 11, 'unplaced-fl-payload': 10 },
  openBytes: 2083410,
});
const residualRow = (cols) => cols.join('\t');
const RESIDUAL_HEAD = 'entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\tclass\tguest\tevidence';
const RESIDUAL_SHA = 'a'.repeat(64);
const residualFile = (...rows) => [RESIDUAL_HEAD, ...rows].join('\n') + '\n';
ok('残余の分類表: 未知の class は拒否する', (() => {
  try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', '$PLUGINSDIR\\a.dll', '0', '1', RESIDUAL_SHA, 'unclassified', '', '']))); return 'accepted'; } catch { return 'threw'; }
})(), 'threw');
ok('残余の分類表: sha256 が無い行は拒否する', (() => {
  try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', '$PLUGINSDIR\\a.dll', '0', '1', '', 'installer-only', '', '']))); return 'accepted'; } catch { return 'threw'; }
})(), 'threw');
ok('残余の分類表: installer-only は $PLUGINSDIR か $TEMP 宛てでなければ拒否する', (() => {
  try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', 'Data\\a.dll', '0', '1', RESIDUAL_SHA, 'installer-only', '', '']))); return 'accepted'; } catch { return 'threw'; }
})(), 'threw');
ok('残余の分類表: entry の重複と 10 列でない行は拒否する', [
  (() => { try { m.checkResidualClasses(residualFile(residualRow(['1', 'o', 'x', 'a', '0', '1', RESIDUAL_SHA, 'in-tree', '', '']), residualRow(['1', 'o', 'x', 'a', '0', '1', RESIDUAL_SHA, 'in-tree', '', ''])) ); return 'accepted'; } catch { return 'threw'; } })(),
  (() => { try { m.checkResidualClasses(residualFile(residualRow(['2', 'o', 'x', 'a', '0', '1', RESIDUAL_SHA, 'in-tree', '']))); return 'accepted'; } catch { return 'threw'; } })(),
], ['threw', 'threw']);
ok('残余の分類表: placed-fl-payload は宛先の末尾が NSIS の対象名と一致する安全なパスを要する', [
  (() => { try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', 'a.wav', '0', '1', RESIDUAL_SHA, 'placed-fl-payload', 'Data\\Other\\b.wav', '']))); return 'accepted'; } catch { return 'threw'; } })(),
  (() => { try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', 'a.wav', '0', '1', RESIDUAL_SHA, 'placed-fl-payload', '', '']))); return 'accepted'; } catch { return 'threw'; } })(),
  (() => { try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', 'a.wav', '0', '1', RESIDUAL_SHA, 'placed-fl-payload', 'Data\\..\\a.wav', '']))); return 'accepted'; } catch { return 'threw'; } })(),
  (() => { try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', 'a.wav', '0', '1', RESIDUAL_SHA, 'placed-fl-payload', 'Data\\a.wav', '']))); return 'accepted'; } catch { return 'threw'; } })(),
], ['threw', 'threw', 'threw', 'accepted']);
ok('残余の分類表: placed 以外の class に宛先(guest)を書けば拒否する', (() => {
  try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', '$TEMP\\a.exe', '0', '1', RESIDUAL_SHA, 'installer-only', 'Data\\a.exe', '']))); return 'accepted'; } catch { return 'threw'; }
})(), 'threw');
ok('残余の分類表: 見出しが違えば拒否する', (() => {
  try { m.checkResidualClasses('entry\tlocation\n1\to\n'); return 'accepted'; } catch { return 'threw'; }
})(), 'threw');
{
  const { INSTALLER_ONLY_RE } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
  ok('INSTALLER_ONLY_RE: $PLUGINSDIR と $TEMP(大文字小文字を問わず、語の終わりで)だけに一致する', [
    ['$PLUGINSDIR\\a.dll', '$TEMP\\b.exe', '$0 -> $temp\\c.exe', 'x\\$pluginsdir\\d'].map((s) => INSTALLER_ONLY_RE.test(s)),
    ['$TEMPLATES\\a.flp', 'Data\\$TEMPLATES\\b', '$PLUGINSDIRX\\c'].map((s) => INSTALLER_ONLY_RE.test(s)),
  ], [[true, true, true, true], [false, false, false]]);
}
ok('残余の分類表: installer-only の $TEMPLATES 宛ては拒否する(永続フォルダは分類できない)', (() => {
  try { m.checkResidualClasses(residualFile(residualRow(['1', 'outside-section', 'x', '$TEMPLATES\\a.flp', '0', '1', RESIDUAL_SHA, 'installer-only', '', '']))); return 'accepted'; } catch { return 'threw'; }
})(), 'threw');
ok('未分類の残余: $TEMPLATES 宛ては installer-only ではないので、表を書く前の検査で拾う', m.unclassifiedResiduals([{ target: '$TEMPLATES\\a.flp' }, { target: '$TEMP\\b.exe' }, { target: '$PLUGINSDIR\\c.dll' }]).map((r) => r.target), ['$TEMPLATES\\a.flp']);

// 実測の残余行と分類表の照合(生成経路の fail-closed)。分類表の行をそのまま実測と見なし、ずれた物は拒否する
const reviewedRows = residualsText.split('\n').filter((l) => l !== '' && !l.startsWith('#')).slice(1).map((l) => l.split('\t'));
const measuredRows = (rows = reviewedRows) => rows.map(([entry, location, reason, target, offset, bytes, sha]) => ({ entry, location, reason, target, offset, bytes, sha256: sha }));
const rejects = (fn) => {
  try { fn(); return 'accepted'; } catch { return 'threw'; }
};
ok('reconcileResiduals: 実測行が分類表と全列一致すれば、分類の件数と未同梱の大きさを返す', m.reconcileResiduals(measuredRows(), residualsText), {
  rows: 173,
  counts: { 'installer-only': 148, 'in-tree': 4, 'placed-fl-payload': 11, 'unplaced-fl-payload': 10 },
  openBytes: 2083410,
});
{
  const placed = m.placedFiles(measuredRows());
  ok('placedFiles: 宛先が確定した 11 件を、実測のオフセットと宛先で返す(Mellotron_02 の SYM_STR_*.wav)', [
    placed.length,
    placed[0],
    placed[placed.length - 1],
    placed.every(([guest]) => guest.startsWith('Data\\Patches\\Packs\\FL Mobile Samples\\Mellotron_02\\')),
  ], [11, ['Data\\Patches\\Packs\\FL Mobile Samples\\Mellotron_02\\SYM_STR_C_2.wav', 678993], ['Data\\Patches\\Packs\\FL Mobile Samples\\Mellotron_02\\SYM_STR_F_6.wav', 2247653], true]);
  ok('placedFiles: Section 0 のファイルと同じ宛先があれば拒否する(上書きしない)', rejects(() => m.placedFiles(measuredRows(), [[placed[0][0].toUpperCase(), 0]])), 'threw');
  ok('placedFiles: 実測の sha256 が分類表と違えば拒否する', rejects(() => m.placedFiles(measuredRows().map((r) => (r.entry === '416' ? { ...r, sha256: RESIDUAL_SHA } : r)))), 'threw');
}
ok('reconcileResiduals: 分類表に無い entry が実測に出たら拒否する(未分類の残余)', rejects(() => m.reconcileResiduals([...measuredRows(), { entry: '999999', location: 'outside-section', reason: 'non-section0-extract', target: 'x.dll', offset: '0', bytes: '1', sha256: RESIDUAL_SHA }], residualsText)), 'threw');
ok('reconcileResiduals: 1 列でも違えば拒否する(sha256・target)', [
  rejects(() => m.reconcileResiduals(measuredRows().map((r, i) => (i === 0 ? { ...r, sha256: RESIDUAL_SHA } : r)), residualsText)),
  rejects(() => m.reconcileResiduals(measuredRows().map((r, i) => (i === 5 ? { ...r, target: 'other.dll' } : r)), residualsText)),
], ['threw', 'threw']);
ok('reconcileResiduals: 分類表にあるのに実測に無い entry があれば拒否する', rejects(() => m.reconcileResiduals(measuredRows(reviewedRows.slice(1)), residualsText)), 'threw');
ok('reconcileResiduals: bytes が読まれていない(空)実測は拒否する', rejects(() => m.reconcileResiduals(measuredRows().map((r) => ({ ...r, bytes: '' })), residualsText)), 'threw');
ok('gateResiduals: 分類表の対象(ci/artifacts.lock の FL Studio)以外のインストーラには適用せず null を返す', m.gateResiduals(TOOL, []), null);
ok('assertNoOpenResiduals: 未同梱の FL 資産が残れば表を書かない(拒否する)', (() => {
  try { m.assertNoOpenResiduals(m.checkResidualClasses(residualsText)); return 'passed'; } catch { return 'threw'; }
})(), 'threw');
ok('assertNoOpenResiduals: 未同梱が 0 件なら通す', (() => {
  try { m.assertNoOpenResiduals({ rows: 1, counts: { 'installer-only': 1, 'in-tree': 0, 'unplaced-fl-payload': 0 }, openBytes: 0 }); return 'passed'; } catch { return 'threw'; }
})(), 'passed');

// --from-dir の残余照合(RESIDUALS.tsv の 7 列を直接モードと同じ規則で見る)
const RESIDUALS7_HEAD = 'entry\tlocation\treason\ttarget\toffset\tbytes\tsha256';
const gateFromDirText = (text) => {
  const dir = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fi-gate-'));
  try {
    fs.writeFileSync(path.join(dir, 'RESIDUALS.tsv'), text);
    try {
      return m.gateFromDirResiduals(dir);
    } catch {
      return 'threw';
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
ok('gateFromDirResiduals: FL Studio の分類表と同じ残余の集合は、未同梱が残るため拒否する', gateFromDirText(
  [RESIDUALS7_HEAD, ...reviewedRows.map((r) => r.slice(0, 7).join('\t'))].join('\n') + '\n',
), 'threw');
ok('gateFromDirResiduals: 分類表と違う集合で、残余が $PLUGINSDIR・$TEMP 宛てだけなら、直接モードと同じ規則で通す(null を返す)', gateFromDirText(
  [RESIDUALS7_HEAD, `1\tsection:0\tsection0-temp-or-pluginsdir\t$0 -> $TEMP\\a.exe\t0\t3\t${sha256(Buffer.from('abc'))}`].join('\n') + '\n',
), null);
ok('gateFromDirResiduals: 分類表と違う集合で、残余が $TEMPLATES 宛て(永続フォルダ)なら、$TEMP と誤認せず拒否する', gateFromDirText(
  [RESIDUALS7_HEAD, `1\tsection:0\tsection0-non-instdir\t$TEMPLATES\\x.flp\t0\t3\t${sha256(Buffer.from('abc'))}`].join('\n') + '\n',
), 'threw');
ok('gateFromDirResiduals: 分類表と違う集合で、未分類の残余(宛先が $TEMP 以外)があれば拒否する', gateFromDirText(
  [RESIDUALS7_HEAD, `1\toutside-section\tnon-section0-extract\tILWASAPI2ASIO.dll\t0\t3\t${sha256(Buffer.from('abc'))}`].join('\n') + '\n',
), 'threw');
ok('gateFromDirResiduals: 見出しが 7 列でなければ拒否する', gateFromDirText('entry\tlocation\n1\to\n'), 'threw');
ok('gateFromDirResiduals: FL Studio の分類表の一部(open を欠き installer-only だけ残った集合)は、表を書かず拒否する', gateFromDirText(
  [RESIDUALS7_HEAD, ...reviewedRows.filter((r) => r[7] === 'installer-only').map((r) => r.slice(0, 7).join('\t'))].join('\n') + '\n',
), 'threw');
ok('gateFromDirResiduals: 行の無い RESIDUALS.tsv(見出しだけ)は、残余の照合ができないため拒否する', gateFromDirText(`${RESIDUALS7_HEAD}\n`), 'threw');
{
  const placedRows = reviewedRows.filter((cols) => cols[7] === 'placed-fl-payload').map((cols) => ({ guest: cols[8], bytes: cols[5], sha256: cols[6], kind: 'other', imports: '' }));
  const summary = { counts: { 'placed-fl-payload': 11 } };
  ok('assertFromDirHasPlaced: 配置済み FL 資産 11 件が展開ツリーの行に分類表どおりあれば通す', rejects(() => m.assertFromDirHasPlaced(summary, placedRows)), 'accepted');
  ok('assertFromDirHasPlaced: 配置済み FL 資産が展開ツリーに無い(古い展開)なら拒否する', rejects(() => m.assertFromDirHasPlaced(summary, [])), 'threw');
  ok('assertFromDirHasPlaced: 配置済み FL 資産の sha256 が分類表と違えば拒否する', rejects(() => m.assertFromDirHasPlaced(summary, placedRows.map((r, i) => (i === 0 ? { ...r, sha256: RESIDUAL_SHA } : r)))), 'threw');
  ok('assertFromDirHasPlaced: 分類表と違う集合(null)は、行によらず通す', rejects(() => m.assertFromDirHasPlaced(null, [])), 'accepted');
}

// コミット済みの inputs/installer-files.tsv: $0 行は無く、全行に bytes と小文字 16 進 sha256、安全な相対パス(未解決の NSIS 変数なし)
const INSTALLER_FILES = path.join(ROOT, 'inputs/installer-files.tsv');
const installerRows = fs.readFileSync(INSTALLER_FILES, 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#')).slice(1).map((l) => l.split('\t'));
ok('inputs/installer-files.tsv: 見出しの次は 27412 行(Section 0 の 27401 件と placed 11 件)、$0 の行は無い', [installerRows.length, installerRows.some(([g]) => g === '$0')], [27412, false]);
{
  const byGuest = new Map(installerRows.map((cols) => [cols[0], cols]));
  const placedReviewed = reviewedRows.filter((cols) => cols[7] === 'placed-fl-payload');
  ok('inputs/installer-files.tsv: placed 11 件は分類表の宛先・bytes・sha256 と一致し、kind は other、imports は空', placedReviewed.map((cols) => {
    const row = byGuest.get(cols[8]);
    return row !== undefined && row[1] === cols[5] && row[2] === cols[6] && row[3] === 'other' && row[4] === '';
  }), placedReviewed.map(() => true));
}
const brokenInstallerRows = installerRows.filter(([guest, bytes, sha, kind, imports, ...extra]) => {
  if (extra.length > 0 || imports === undefined) return true;
  if (!/^(?:0|[1-9][0-9]*)$/.test(bytes) || !/^[0-9a-f]{64}$/.test(sha) || !['dll', 'exe', 'other'].includes(kind)) return true;
  return rejects(() => m.assertSafeGuest(guest, 'inputs/installer-files.tsv')) === 'threw';
});
ok('inputs/installer-files.tsv: 全行が 5 列で、bytes・sha256 があり、guest は安全な相対パス(未解決の NSIS 変数なし)', brokenInstallerRows.slice(0, 3), []);
ok('inputs/installer-files.tsv: 見出しは 5 列の guest/bytes/sha256/kind/imports', fs.readFileSync(INSTALLER_FILES, 'utf8').split('\n').find((l) => l.startsWith('guest\t')), 'guest\tbytes\tsha256\tkind\timports');

process.exitCode = failed ? 1 : 0;
