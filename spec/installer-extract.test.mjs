#!/usr/bin/env node
// spec/installer-extract.test.mjs : tools/installer-extract.mjs(接頭辞に一致する全ファイルを、インストール先の相対のパスで書く)を確かめる。実物のインストーラは使わない。
// NSIS は合成する(ヘッダは LZMA1 で圧縮する。テストの中の小さな符号化器で作る。ファイルの中身は無圧縮)。spec/installer-files.test.mjs の合成と同じ作り。
// 一時ファイルはリポジトリの .tmp-spec-fe-* に作り、終わったら消す。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/installer-extract.mjs');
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

// 合成の NSIS: files の順に、SetOutPath($INSTDIR\dir)・任意の前置 assignVar・任意の betweenOps(数値の命令)・ExtractFile(name) を並べる。extraSections は Section 1 以降の files の列。
// rawSections は [code, size] の列で、命令の範囲をそのまま節に足す(節が重なる不正なインストーラを作る)。
// outsideOps は節の外の命令の列(fn(str, 命令の番号, outsideData の各ストリームの位置) で 1 命令を返す)。outsideData は節の外の抽出の中身(節の外の命令から位置で指す)。
function nsisInstaller(files, { extraSections = [], rawSections = [], outsideOps = [], outsideData = [] } = {}) {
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
    entries.push([11, str(f.outPath ?? (f.dir === '' ? '$INSTDIR' : `$INSTDIR\\${f.dir}`)), 1, 0, 0, 0, 0]);
    if (f.assignVar) entries.push([27, f.assignVar[0], str(f.assignVar[1]), 0, 0, 0, 0]);
    if (f.betweenOps) entries.push(...f.betweenOps);
    entries.push([20, 1, str(f.name), streamOff, 0, 0, 0]);
    const w = Buffer.alloc(4);
    w.writeUInt32LE(f.data.length, 0);
    streams.push(Buffer.concat([w, f.data]));
    streamOff += 4 + f.data.length;
  };
  for (const f of files) pushFile(f);
  const secDefs = [{ code: 0, size: entries.length }];
  for (const secFiles of extraSections) {
    const start = entries.length;
    for (const f of secFiles) pushFile(f);
    secDefs.push({ code: start, size: entries.length - start });
  }
  for (const [code, size] of rawSections) secDefs.push({ code, size });
  const outsideOffs = outsideData.map((data) => {
    const at = streamOff;
    const w = Buffer.alloc(4);
    w.writeUInt32LE(data.length, 0);
    streams.push(Buffer.concat([w, data]));
    streamOff += 4 + data.length;
    return at;
  });
  for (const fn of outsideOps) entries.push(fn(str, entries.length, outsideOffs));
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
  { dir: 'Plugins\\Fruity\\Effects', name: 'Fruity Balance_x64.dll', data: Buffer.from('balance dll') },
  { dir: 'Plugins\\Fruity\\Effects', name: 'Readme.txt', data: Buffer.from('a file of the prefix, not a DLL') },
  { dir: 'Plugins\\Fruity\\Effects', name: 'Dup.dll', data: Buffer.from('old') },
  { dir: 'Plugins\\Fruity\\Effects', name: 'DUP.dll', data: Buffer.from('new') },
  { dir: 'Plugins\\Fruity\\EffectsX', name: 'Other.dll', data: Buffer.from('outside, a longer name') },
  { dir: 'Plugins\\Fruity\\Generators\\FLEX', name: 'engine_x64.dll', data: Buffer.from('flex') },
  { dir: 'Artwork\\Themes', name: 'Ash.flstheme', data: Buffer.from('theme') },
  { dir: 'Shared\\Artwork', name: 'x.png', data: Buffer.from('shared, not the prefix') },
  { dir: 'Data\\System', name: 'Empty.flp', data: Buffer.from('project') },
  { dir: 'Data\\System', name: 'Sub\\deep.txt', data: Buffer.from('deep') },
  { dir: '', name: 'Program.exe', data: Buffer.from('MZ outside') },
  { dir: '', name: '$PLUGINSDIR\\tmp.dll', data: Buffer.from('tmp') },
];

// 1. selectFiles(依存の注入): 接頭辞は段の単位で一致し、大文字・小文字を区別せず、同じ guest は後の物、順は guest の小文字の順
{
  const rows = m.selectFiles([['Artwork\\Themes\\a.flstheme', 1], ['artwork\\themes\\A.flstheme', 2], ['Data\\System.nfo', 3], ['Data\\SystemX\\y', 4], ['Data\\System\\z.flp', 5]], ['Data\\System\\']);
  ok('selectFiles: 接頭辞は段の単位で一致する(Data\\SystemX と Data\\System.nfo は外れる)', rows, [{ guest: 'Data\\System\\z.flp', off: 5 }]);
  ok('selectFiles: 同じ guest(大文字・小文字の違い)は後の物', m.selectFiles([['Artwork\\A.png', 1], ['artwork\\a.PNG', 2]], ['artwork\\']), [{ guest: 'artwork\\a.PNG', off: 2 }]);
  ok('selectFiles: 接頭辞の大文字・小文字を区別しない', m.selectFiles([['Plugins\\Fruity\\Effects\\a.dll', 1]], ['PLUGINS\\fruity\\EFFECTS\\']).length, 1);
  ok('selectFiles: 一致しない接頭辞には何も選ばない', m.selectFiles([['Artwork\\a', 1]], ['Data\\']), []);
  ok('selectFiles: 選んだ物の順は guest の小文字の順', m.selectFiles([['Artwork\\b', 1], ['Artwork\\A', 2]], ['Artwork\\']).map((r) => r.guest), ['Artwork\\A', 'Artwork\\b']);
  const verdict = (list, pre) => {
    try {
      m.selectFiles(list, pre);
      return 'accepted';
    } catch {
      return 'threw';
    }
  };
  ok('selectFiles: 選んだ物に .. の段があれば落ちる', verdict([['Artwork\\..\\x', 1]], ['Artwork\\']), 'threw');
  ok('selectFiles: コロンを含む段(絶対パス)は落ちる', verdict([['Artwork\\C:x', 1]], ['Artwork\\']), 'threw');
  ok('selectFiles: 選んでいない物の安全でないパスでは落ちない', verdict([['..\\y', 1], ['Artwork\\a', 2]], ['Artwork\\']), 'accepted');
  const exactList = [['FL64.exe', 1], ['FL64 (scaled).exe', 2], ['FL64.exe.bak', 3], ['Artwork\\a', 4]];
  ok('selectExact: 完全なパスだけを、大文字・小文字を区別せず、guest の小文字の順に選ぶ', m.selectExact(exactList, ['fl64.EXE', 'FL64 (scaled).exe']), [{ guest: 'FL64 (scaled).exe', off: 2 }, { guest: 'FL64.exe', off: 1 }]);
  ok('selectExact: 接頭辞の一致では選ばない(FL64 では何も選ばない)', m.selectExact(exactList, ['FL64']), []);
  ok('selectExact: 同じ guest は後の物', m.selectExact([['FL64.exe', 1], ['fl64.exe', 2]], ['FL64.exe']), [{ guest: 'fl64.exe', off: 2 }]);
  ok('selectExact: 指定の無い物は選ばない', m.selectExact(exactList, []), []);
  ok('selectAll: 全件を重複除去(後勝ち)・小文字順で返す', m.selectAll([['Shared\\b.png', 1], ['Artwork\\A.png', 2], ['artwork\\a.PNG', 3], ['Program.exe', 4]]), [
    { guest: 'artwork\\a.PNG', off: 3 },
    { guest: 'Program.exe', off: 4 },
    { guest: 'Shared\\b.png', off: 1 },
  ]);
  ok('selectAll: 危険なパス・未解決 NSIS 変数・予約済みメタデータ名衝突は落ちる', [
    'Artwork\\..\\x', 'Artwork\\C:x', '$0', 'MANIFEST.tsv', 'manifest.tsv\\nested.bin', 'RESIDUALS.tsv', 'residuals.tsv\\nested.bin', 'OPCODES.tsv', 'opcodes.tsv\\nested.bin', 'EXTRACTS.tsv', 'extracts.tsv\\nested.bin',
  ].map((g) => {
    try { m.selectAll([[g, 1]]); return 'accepted'; } catch { return 'threw'; }
  }), Array(11).fill('threw'));
}

// 2. 合成のインストーラを、ツールで読む(CLI)
const T = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-fe-'));
try {
  const inst = path.join(T, 'installer.exe');
  fs.writeFileSync(inst, nsisInstaller(FILES));
  const out = path.join(T, 'out');
  const run = spawnSync(process.execPath, [TOOL, inst, out, 'Plugins\\Fruity\\Effects\\', 'artwork\\', 'Data\\Projects\\', 'Data\\System\\'], { encoding: 'utf8' });
  ok('CLI: 一致する接頭辞があれば終了コード 0', run.status, 0);
  ok('CLI: 一致しない接頭辞(Data\\Projects\\)だけに、警告を 1 件出す', run.stderr.split('\n').filter((l) => l.includes('警告')).map((l) => l.includes('Data\\Projects\\')), [true]);
  const listed = fs.readdirSync(out, { recursive: true }).filter((f) => fs.statSync(path.join(out, f)).isFile()).sort();
  const wantFiles = ['Artwork/Themes/Ash.flstheme', 'Data/System/Empty.flp', 'Data/System/Sub/deep.txt', 'MANIFEST.tsv', 'Plugins/Fruity/Effects/DUP.dll', 'Plugins/Fruity/Effects/Fruity Balance_x64.dll', 'Plugins/Fruity/Effects/Readme.txt'].sort();
  ok('CLI: 書かれた物は、接頭辞に一致する全ファイル(同じ guest は後の物 1 つ)と MANIFEST だけ', listed, wantFiles);
  ok('CLI: 中身はインストーラの物と同じ(接頭辞の下の全ファイル。深い段も)', [
    fs.readFileSync(path.join(out, 'Plugins/Fruity/Effects/DUP.dll'), 'utf8'),
    fs.readFileSync(path.join(out, 'Plugins/Fruity/Effects/Fruity Balance_x64.dll'), 'utf8'),
    fs.readFileSync(path.join(out, 'Data/System/Sub/deep.txt'), 'utf8'),
  ], ['new', 'balance dll', 'deep']);
  const manifest = fs.readFileSync(path.join(out, 'MANIFEST.tsv'), 'utf8').split('\n').filter((l) => l !== '');
  const rowsWant = [
    ['Artwork\\Themes\\Ash.flstheme', 'theme'],
    ['Data\\System\\Empty.flp', 'project'],
    ['Data\\System\\Sub\\deep.txt', 'deep'],
    ['Plugins\\Fruity\\Effects\\DUP.dll', 'new'],
    ['Plugins\\Fruity\\Effects\\Fruity Balance_x64.dll', 'balance dll'],
    ['Plugins\\Fruity\\Effects\\Readme.txt', 'a file of the prefix, not a DLL'],
  ].map(([g, s]) => [g, String(Buffer.byteLength(s)), sha256(Buffer.from(s))].join('\t'));
  ok('MANIFEST: 見出し(guest・bytes・sha256)の次に、書いた物を guest の小文字の順で', manifest, ['guest\tbytes\tsha256', ...rowsWant]);
  ok('CLI: 接頭辞に無い物(隣の名前・Shared・インストール直下・$PLUGINSDIR)は書かない', listed.filter((f) => /Other|x[.]png|Program[.]exe|tmp[.]dll/.test(f)), []);
  ok('CLI: 出力にも MANIFEST にも標準出力・標準エラーにも、絶対パス(ドライブ名・会社名の段)が無い', [
    /[A-Za-z]:/.test(fs.readFileSync(path.join(out, 'MANIFEST.tsv'), 'utf8')) || listed.some((f) => /:/.test(f)),
    /Program Files|Image-Line/.test(run.stdout + run.stderr + fs.readFileSync(path.join(out, 'MANIFEST.tsv'), 'utf8')),
  ], [false, false]);
  const cli = spawnSync(process.execPath, [TOOL], { encoding: 'utf8' });
  ok('CLI: 引数が無ければ使い方を出し、終了コード 64', cli.status, 64);
  const noSlash = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o2'), 'Artwork'], { encoding: 'utf8' });
  ok('CLI: \\ で終わらない引数は完全なパスとして扱う。一覧に無ければ、終了コード 1 で、何も書かない', [noSlash.status, fs.existsSync(path.join(T, 'o2'))], [1, false]);
  const none = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o3'), 'Data\\Projects\\', 'Help\\'], { encoding: 'utf8' });
  ok('CLI: 一致が 1 件も無ければ 1 で終わり、何も書かない', [none.status, fs.existsSync(path.join(T, 'o3'))], [1, false]);
  ok('CLI: 一致が無い接頭辞は、接頭辞ごとに警告を出す(2 件)', none.stderr.split('\n').filter((l) => l.includes('警告')).length, 2);
  const bad = spawnSync(process.execPath, [TOOL, path.join(T, 'missing.exe'), path.join(T, 'o4'), 'Artwork\\'], { encoding: 'utf8' });
  ok('CLI: インストーラが無ければ 0 以外で終わる', bad.status !== 0, true);
  // --file GUEST: インストール先の相対の完全なパス(ルート直下の物を選ぶ)。接頭辞の規則(\ で終わる)は変えない
  const exactOut = path.join(T, 'o5');
  const exact = spawnSync(process.execPath, [TOOL, inst, exactOut, '--file', 'Program.exe', '--file', 'artwork\\THEMES\\ash.flstheme'], { encoding: 'utf8' });
  ok('CLI --file: 完全なパス(大文字・小文字を区別しない)を指定すれば終了コード 0', exact.status, 0);
  const exactListed = fs.readdirSync(exactOut, { recursive: true }).filter((f) => fs.statSync(path.join(exactOut, f)).isFile()).sort();
  ok('CLI --file: 書かれた物は、指定の完全なパスの物と MANIFEST だけ', exactListed, ['Artwork/Themes/Ash.flstheme', 'MANIFEST.tsv', 'Program.exe']);
  ok('CLI --file: 中身はインストーラの物と同じ', [fs.readFileSync(path.join(exactOut, 'Program.exe'), 'utf8'), fs.readFileSync(path.join(exactOut, 'Artwork/Themes/Ash.flstheme'), 'utf8')], ['MZ outside', 'theme']);
  const exactNone = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o6'), '--file', 'Nope.exe'], { encoding: 'utf8' });
  ok('CLI --file: 一致が無ければ 1 で終わり、何も書かず、エラーを 1 件出す', [exactNone.status, fs.existsSync(path.join(T, 'o6')), exactNone.stderr.split('\n').filter((l) => l.includes('エラー') && l.includes('Nope.exe')).length], [1, false, 1]);
  // 接頭辞一覧ファイル(ci/plugin-builtin-prefixes.txt 等)の行は、行の形で分ける: \ で終わる物は接頭辞(その下の全ファイル)、\ で終わらない物は完全なパス(一覧に無ければ失敗)
  const mixOut = path.join(T, 'o9');
  const mix = spawnSync(process.execPath, [TOOL, inst, mixOut, 'Plugins\\Fruity\\Effects\\', 'artwork\\THEMES\\ash.flstheme'], { encoding: 'utf8' });
  ok('CLI 混在: 接頭辞の行と完全なパスの行が、どちらも一致すれば、終了コード 0', mix.status, 0);
  const mixListed = fs.existsSync(mixOut) ? fs.readdirSync(mixOut, { recursive: true }).filter((f) => fs.statSync(path.join(mixOut, f)).isFile()).sort() : [];
  ok('CLI 混在: 書かれた物は、接頭辞の下の全ファイルと、完全なパスの物(MANIFEST を含む)だけ', mixListed, ['Artwork/Themes/Ash.flstheme', 'MANIFEST.tsv', 'Plugins/Fruity/Effects/DUP.dll', 'Plugins/Fruity/Effects/Fruity Balance_x64.dll', 'Plugins/Fruity/Effects/Readme.txt'].sort());
  const mixMiss = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o10'), 'Artwork\\', 'Artwork\\Themes\\nope.flstheme'], { encoding: 'utf8' });
  ok('CLI 混在: 一覧に無い完全なパスの行があれば、終了コード 1 で、何も書かず、そのパスをエラーに出す', [mixMiss.status, fs.existsSync(path.join(T, 'o10')), mixMiss.stderr.includes('Artwork\\Themes\\nope.flstheme')], [1, false, true]);
  const bare = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o11'), ''], { encoding: 'utf8' });
  ok('CLI: 空の引数は、終了コード 64 で、何も書かない', [bare.status, fs.existsSync(path.join(T, 'o11'))], [64, false]);
  const lone = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o12'), '\\'], { encoding: 'utf8' });
  ok('CLI: 長さ 1 の \\ だけの引数は、接頭辞として不正で、終了コード 64 で、何も書かない', [lone.status, fs.existsSync(path.join(T, 'o12'))], [64, false]);
  const exactSlash = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o7'), '--file', 'Artwork\\'], { encoding: 'utf8' });
  ok('CLI --file: 末尾が \\ の物は完全なパスではないので、終了コード 64 で、何も書かない', [exactSlash.status, fs.existsSync(path.join(T, 'o7'))], [64, false]);
  const exactNoValue = spawnSync(process.execPath, [TOOL, inst, path.join(T, 'o8'), '--file'], { encoding: 'utf8' });
  ok('CLI --file: 値が無ければ、終了コード 64 で、何も書かない', [exactNoValue.status, fs.existsSync(path.join(T, 'o8'))], [64, false]);

  // 3. --all モード(L-127 Stage 1): Section 0 の $INSTDIR ファイルを単一パスで展開し、残余命令を RESIDUALS.tsv へ機械出力する
  const allInst = path.join(T, 'all.exe');
  fs.writeFileSync(allInst, nsisInstaller([
    ...FILES,
    { dir: 'Data\\Patches', name: '$100 Bill.wav', data: Buffer.from('wav') },
    { dir: '', name: '$0', assignVar: [0, '$TEMP\\bootstrap.exe'], data: Buffer.from('tmp') },
  ]));
  const allOut = path.join(T, 'all-out');
  const allRun = spawnSync(process.execPath, [TOOL, allInst, allOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: Section 0 の $INSTDIR ファイルを展開し終了コード 0', allRun.status, 0);
  const allListed = fs.readdirSync(allOut, { recursive: true }).filter((f) => fs.statSync(path.join(allOut, f)).isFile()).sort();
  ok('CLI --all: $PLUGINSDIR と $TEMP 宛 $0 を除く全 11 件と MANIFEST.tsv・OPCODES.tsv・RESIDUALS.tsv・EXTRACTS.tsv を書く', allListed, [
    'Artwork/Themes/Ash.flstheme',
    'Data/Patches/$100 Bill.wav',
    'Data/System/Empty.flp',
    'Data/System/Sub/deep.txt',
    'EXTRACTS.tsv',
    'MANIFEST.tsv',
    'OPCODES.tsv',
    'Plugins/Fruity/Effects/DUP.dll',
    'Plugins/Fruity/Effects/Fruity Balance_x64.dll',
    'Plugins/Fruity/Effects/Readme.txt',
    'Plugins/Fruity/EffectsX/Other.dll',
    'Plugins/Fruity/Generators/FLEX/engine_x64.dll',
    'Program.exe',
    'RESIDUALS.tsv',
    'Shared/Artwork/x.png',
  ].sort());
  const residualsLines = fs.readFileSync(path.join(allOut, 'RESIDUALS.tsv'), 'utf8').replace(/\n$/, '').split('\n');
  const tmpSha = sha256(Buffer.from('tmp'));
  ok('CLI --all: RESIDUALS.tsv に 10 列見出しと未展開 EXTRACTFILE 2 件(bytes/sha256 付き、window・stop・source は空)を機械出力し生 opcode ヒストグラムを標準出力する', [
    residualsLines[0],
    residualsLines.length,
    residualsLines.some((l) => l.includes(`temp-or-pluginsdir\t$PLUGINSDIR\\tmp.dll\t`) && l.endsWith(`\t3\t${tmpSha}\t\t\t`)),
    residualsLines.some((l) => l.includes(`temp-or-pluginsdir\t$0 -> $TEMP\\bootstrap.exe\t`) && l.endsWith(`\t3\t${tmpSha}\t\t\t`)),
    allRun.stdout.includes('opcodes: 11:14,20:14,27:1'),
    fs.readFileSync(path.join(allOut, 'OPCODES.tsv'), 'utf8'),
  ], ['entry\tlocation\treason\ttarget\toffset\tbytes\tsha256\twindow\tstop\tsource', 3, true, true, true, 'opcode\tcount\n11\t14\n20\t14\n27\t1\n']);
  // 展開した命令は畳む前に数える: Plugins\Fruity\Effects\Dup.dll と DUP.dll は表で 1 件だが、命令は 2 件
  ok('CLI --all: EXTRACTS.tsv は展開した命令数を畳む前に数える(同じ guest の 2 命令も 2 件)', fs.readFileSync(path.join(allOut, 'EXTRACTS.tsv'), 'utf8'), 'written\n12\n');

  const allMixed = spawnSync(process.execPath, [TOOL, allInst, path.join(T, 'all-mix'), '--all', 'Artwork\\'], { encoding: 'utf8' });
  ok('CLI --all: 他引数との混在は終了コード 64 で何も書かない', [allMixed.status, fs.existsSync(path.join(T, 'all-mix'))], [64, false]);

  // 3b. --all の placed-fl-payload 経路: 節の外の関数内で、直前の SetOutPath と登録変数の代入から宛先が導ける抽出は展開する。残余の表には導出の行として残す
  const placedInst = path.join(T, 'placed.exe');
  fs.writeFileSync(placedInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('section a') }], {
    outsideData: [Buffer.from('placed wav'), Buffer.from('placed bin')],
    outsideOps: [
      (str) => [11, str('$INSTDIR\\Data\\Func'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
      (str) => [27, 0, str('y.bin'), 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('$0'), offs[1], 0, 0, 0],
    ],
  }));
  const placedOut = path.join(T, 'placed-out');
  const placedRun = spawnSync(process.execPath, [TOOL, placedInst, placedOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 導けた宛先の抽出(placed-fl-payload)を、節の中の物と並べて展開し終了コード 0', placedRun.status, 0);
  const placedListed = fs.readdirSync(placedOut, { recursive: true }).filter((f) => fs.statSync(path.join(placedOut, f)).isFile()).sort();
  ok('CLI --all: 導けた宛先は、インストール先の相対パスで書く(直接の $0 の代入も含む)', placedListed, ['Data/Func/x.wav', 'Data/Func/y.bin', 'Data/a.dat', 'EXTRACTS.tsv', 'MANIFEST.tsv', 'OPCODES.tsv', 'RESIDUALS.tsv']);
  ok('CLI --all: 導けた宛先の中身は、インストーラの抽出の中身と同じ', [fs.readFileSync(path.join(placedOut, 'Data/Func/x.wav'), 'utf8'), fs.readFileSync(path.join(placedOut, 'Data/Func/y.bin'), 'utf8')], ['placed wav', 'placed bin']);
  const placedRes = fs.readFileSync(path.join(placedOut, 'RESIDUALS.tsv'), 'utf8').replace(/\n$/, '').split('\n').slice(1).map((l) => l.split('\t'));
  ok('CLI --all: RESIDUALS.tsv の導出の行は placed-outside-section で、target は 元の名 -> 導いた宛先(展開済みでも残余表に記録する)', placedRes.map((c) => [c[0], c[2], c[3]]), [
    ['3', 'placed-outside-section', 'x.wav -> Data\\Func\\x.wav'],
    ['5', 'placed-outside-section', '$0 -> Data\\Func\\y.bin'],
  ]);
  ok('CLI --all: 標準出力は導けた宛先の件数(placed-fl-payload 2 件)を出す', placedRun.stdout.includes('placed-fl-payload 2 件'), true);

  const clashInst = path.join(T, 'placed-clash.exe');
  fs.writeFileSync(clashInst, nsisInstaller([{ dir: 'Data\\Func', name: 'x.wav', data: Buffer.from('section wav') }], {
    outsideData: [Buffer.from('placed wav')],
    outsideOps: [
      (str) => [11, str('$INSTDIR\\Data\\Func'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
    ],
  }));
  const clashOut = path.join(T, 'placed-clash-out');
  const clashRun = spawnSync(process.execPath, [TOOL, clashInst, clashOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 導けた宛先が節の中の同じ guest と内容が違えば、終了コード 1 で何も書かない', [clashRun.status, fs.existsSync(clashOut)], [1, false]);

  const escInst = path.join(T, 'placed-escape.exe');
  fs.writeFileSync(escInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('section a') }], {
    outsideData: [Buffer.from('escape')],
    outsideOps: [
      (str) => [11, str('$INSTDIR\\..\\Evil'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
    ],
  }));
  const escOut = path.join(T, 'placed-escape-out');
  const escRun = spawnSync(process.execPath, [TOOL, escInst, escOut, '--all'], { encoding: 'utf8' });
  const escListed = fs.existsSync(escOut) ? fs.readdirSync(escOut, { recursive: true }).filter((f) => fs.statSync(path.join(escOut, f)).isFile()).sort() : [];
  ok('CLI --all: .. で出る宛先は導かず、残余(outside-section)のまま、展開は節の中の物だけ', [escRun.status, escListed], [0, ['Data/a.dat', 'EXTRACTS.tsv', 'MANIFEST.tsv', 'OPCODES.tsv', 'RESIDUALS.tsv']]);

  const wavInst = path.join(T, 'placed-wav.exe');
  fs.writeFileSync(wavInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('section a') }], {
    outsideData: [Buffer.from('wav bytes')],
    outsideOps: [
      (str) => [11, str('$INSTDIR\\Data\\Func'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('$100 Bill.wav'), offs[0], 0, 0, 0],
    ],
  }));
  const wavOut = path.join(T, 'placed-wav-out');
  const wavRun = spawnSync(process.execPath, [TOOL, wavInst, wavOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 節の外の関数内で、$1 で始まる文字どおりの名前(Data\\Func\\$100 Bill.wav)は、導けた宛先として展開する', [
    wavRun.status,
    fs.readFileSync(path.join(wavOut, 'Data/Func/$100 Bill.wav'), 'utf8'),
  ], [0, 'wav bytes']);

  // 節の外の $_OUTDIR: 直前の Assign $_OUTDIR $OUTDIR の時点の出力先(Data)の下の Sub を指す。間に別の SetOutPath(Func)があっても Data\Sub\x.wav に導く
  const chainInst = path.join(T, 'placed-outdir-chain.exe');
  fs.writeFileSync(chainInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('section a') }], {
    outsideData: [Buffer.from('chain wav')],
    outsideOps: [
      (str) => [11, str('$INSTDIR\\Data'), 1, 0, 0, 0, 0],
      (str) => [27, 31, str('$OUTDIR'), 0, 0, 0, 0],
      (str) => [11, str('$INSTDIR\\Data\\Func'), 1, 0, 0, 0, 0],
      (str) => [11, str('$_OUTDIR\\Sub'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
    ],
  }));
  const chainOut = path.join(T, 'placed-outdir-chain-out');
  const chainRun = spawnSync(process.execPath, [TOOL, chainInst, chainOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: $_OUTDIR の連鎖で導けた宛先(Data\\Sub\\x.wav)を展開し、終了コード 0 で中身を書く', [
    chainRun.status,
    fs.readFileSync(path.join(chainOut, 'Data/Sub/x.wav'), 'utf8'),
  ], [0, 'chain wav']);

  // 節の範囲が重なり、命令 1 を 2 つの節が展開する(行は 2 件)。照合(assertExtractPartition)が二重を見つけ、何も書かずに止まる
  const overlapInst = path.join(T, 'overlap-sections.exe');
  fs.writeFileSync(overlapInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('overlap') }], { rawSections: [[1, 1]] }));
  const overlapOut = path.join(T, 'overlap-out');
  const overlapRun = spawnSync(process.execPath, [TOOL, overlapInst, overlapOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 節の範囲が重なり同じ命令を 2 回展開するなら、照合が二重を見つけて終了コード 1 で何も書かない', [
    overlapRun.status,
    fs.existsSync(overlapOut),
    overlapRun.stderr.includes('命令 1 が展開と残余の両方、または 2 回に入っている'),
  ], [1, false, true]);

  const unresInst = path.join(T, 'unres.exe');
  fs.writeFileSync(unresInst, nsisInstaller([{ dir: '', name: '$0', data: Buffer.from('bad') }]));
  const unresRun = spawnSync(process.execPath, [TOOL, unresInst, path.join(T, 'all-unres'), '--all'], { encoding: 'utf8' });
  ok('CLI --all: 未解決の $0 は終了コード 1 で何も書かない', [unresRun.status, fs.existsSync(path.join(T, 'all-unres'))], [1, false]);
  const unresPrefix = spawnSync(process.execPath, [TOOL, unresInst, path.join(T, 'unres-prefix'), 'Artwork\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: 未解決の $0 のエラーは、命令ごとに理由(代入が無い)を出し、終了コード 1 で何も書かない', [unresPrefix.status, fs.existsSync(path.join(T, 'unres-prefix')), unresPrefix.stderr.includes('命令 1: no-assignment')], [1, false, true]);

  for (const [label, badEntry] of [
    ['MANIFEST ルート衝突', { dir: '', name: 'MANIFEST.tsv', data: Buffer.from('x') }],
    ['MANIFEST ネスト衝突', { dir: 'manifest.tsv', name: 'nested.bin', data: Buffer.from('x') }],
    ['RESIDUALS ルート衝突', { dir: '', name: 'RESIDUALS.tsv', data: Buffer.from('x') }],
    ['RESIDUALS ネスト衝突', { dir: 'residuals.tsv', name: 'nested.bin', data: Buffer.from('x') }],
    ['OPCODES ルート衝突', { dir: '', name: 'OPCODES.tsv', data: Buffer.from('x') }],
    ['OPCODES ネスト衝突', { dir: 'opcodes.tsv', name: 'nested.bin', data: Buffer.from('x') }],
    ['EXTRACTS ルート衝突', { dir: '', name: 'EXTRACTS.tsv', data: Buffer.from('x') }],
    ['EXTRACTS ネスト衝突', { dir: 'extracts.tsv', name: 'nested.bin', data: Buffer.from('x') }],
  ]) {
    const colInst = path.join(T, `${label}.exe`);
    const colOut = path.join(T, `out-${label}`);
    fs.writeFileSync(colInst, nsisInstaller([badEntry]));
    const colRun = spawnSync(process.execPath, [TOOL, colInst, colOut, '--all'], { encoding: 'utf8' });
    ok(`CLI --all (${label}): 終了コード 1 で何も書かない`, [colRun.status, fs.existsSync(colOut)], [1, false]);
  }

  // 4. 登録変数の宛先(installTree が解決する): 接頭辞・--file・--all・seed の一覧は、解決済みの guest で選ぶ
  const regInst = path.join(T, 'reg.exe');
  fs.writeFileSync(regInst, nsisInstaller([{ dir: '', name: '$0', assignVar: [0, '$INSTDIR\\Data\\Reg\\x.dll'], data: Buffer.from('reg dll') }]));
  const regPrefixOut = path.join(T, 'reg-prefix');
  const regPrefix = spawnSync(process.execPath, [TOOL, regInst, regPrefixOut, 'Data\\Reg\\'], { encoding: 'utf8' });
  ok('CLI 登録変数: 接頭辞 Data\\Reg\\ に、解決した $0 の行が一致し、終了コード 0 で中身を書く', [
    regPrefix.status,
    regPrefix.stderr.includes('警告'),
    fs.readFileSync(path.join(regPrefixOut, 'Data/Reg/x.dll'), 'utf8'),
  ], [0, false, 'reg dll']);
  const regFileOut = path.join(T, 'reg-file');
  const regFile = spawnSync(process.execPath, [TOOL, regInst, regFileOut, '--file', 'Data\\Reg\\x.dll'], { encoding: 'utf8' });
  ok('CLI 登録変数: --file の完全なパスも、解決した guest で一致する', [regFile.status, fs.readFileSync(path.join(regFileOut, 'Data/Reg/x.dll'), 'utf8')], [0, 'reg dll']);
  const regAllOut = path.join(T, 'reg-all');
  const regAll = spawnSync(process.execPath, [TOOL, regInst, regAllOut, '--all'], { encoding: 'utf8' });
  ok('CLI 登録変数: --all は解決した guest で書き、RESIDUALS.tsv に残さない', [
    regAll.status,
    fs.existsSync(path.join(regAllOut, 'Data/Reg/x.dll')),
    fs.readFileSync(path.join(regAllOut, 'RESIDUALS.tsv'), 'utf8').trimEnd().split('\n').length,
  ], [0, true, 1]);

  // app/scripts/extract-installer.mjs の --seed も、同じ installTree を読むので、解決した guest で引く
  const { Installer } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis.mjs')).href);
  const { Script, installTree } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/nsis-script.mjs')).href);
  const regReader = new Installer(regInst);
  let regGuest;
  try {
    regGuest = installTree(new Script(regReader))[0][1];
  } finally {
    regReader.close();
  }
  ok('installTree(既定の $INSTDIR): 登録変数の行は、解決した絶対パスになる', regGuest.endsWith('\\Data\\Reg\\x.dll'), true);
  const seedTsv = path.join(T, 'seed.tsv');
  fs.writeFileSync(seedTsv, `${regGuest}\tdata/x.dll\t${sha256(Buffer.from('reg dll'))}\n`);
  const emptyTsv = path.join(T, 'empty.tsv');
  fs.writeFileSync(emptyTsv, '');
  const noPlugins = path.join(T, 'no-plugins');
  fs.mkdirSync(noPlugins);
  const hostRoot = path.join(T, 'host');
  const seedRun = spawnSync(process.execPath, [path.join(ROOT, 'app/scripts/extract-installer.mjs'), regInst, hostRoot, '--dlls', emptyTsv, '--seed', seedTsv, '--plugins', noPlugins, '--external', noPlugins], { encoding: 'utf8' });
  ok('extract-installer --seed: 登録変数の行を解決した guest で引き、SHA-256 を検査して書く', [seedRun.status, fs.readFileSync(path.join(hostRoot, 'data', 'x.dll'), 'utf8')], [0, 'reg dll']);

  // 4a'. installTree が unresolved へ積む reason は、代入が解決できなかった理由(assignmentOf の stop)。解決できた物は積まない
  const reasonOf = (name, files, opts) => {
    const file = path.join(T, `${name}.exe`);
    fs.writeFileSync(file, nsisInstaller(files, opts));
    const reader = new Installer(file);
    try {
      const list = [];
      installTree(new Script(reader), undefined, list);
      return list.map((u) => u.reason);
    } finally {
      reader.close();
    }
  };
  ok('installTree: 節の中の代入が無い $0 の理由は no-assignment', reasonOf('stop-none', [{ dir: '', name: '$0', data: Buffer.from('x') }]), ['no-assignment']);
  ok('installTree: 間の未知の番号 99 で代入が打ち切られれば、理由は番号を含む unknown-opcode:99', reasonOf('stop-unknown', [{ dir: '', name: '$0', assignVar: [0, 'a.bin'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('x') }]), ['unknown-opcode:99']);
  ok('installTree: 部分代入(開始位置あり)の理由は partial-assignment', reasonOf('stop-partial', [{ dir: '', name: '$0', betweenOps: [[27, 0, 0, 5, 0, 0, 0]], data: Buffer.from('x') }]), ['partial-assignment']);
  ok('installTree: 代入と抽出の間の番号 10（属性の設定）は登録変数を変えないので、$0 は解決でき unresolved に積まない', reasonOf('stop-setattr', [{ dir: '', name: '$0', assignVar: [0, 'a.bin'], betweenOps: [[10, 0, 3, 0, 0, 0, 0]], data: Buffer.from('x') }]), []);
  ok('installTree: 節の外の未知の番号 2 の飛び先が、代入の後の抽出(命令 2)なら、理由は jump-target:2', reasonOf('stop-jump', [{ dir: '', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('x') }], { outsideOps: [() => [2, 3, 0, 0, 0, 0, 0]] }), ['jump-target:2']);
  ok('installTree: 解決できた $0 は unresolved に積まない', reasonOf('stop-ok', [{ dir: '', name: '$0', assignVar: [0, 'a.bin'], data: Buffer.from('x') }]), []);
  const thrownStop = (() => {
    const file = path.join(T, 'stop-throw.exe');
    fs.writeFileSync(file, nsisInstaller([{ dir: '', name: '$0', data: Buffer.from('x') }]));
    const reader = new Installer(file);
    try {
      installTree(new Script(reader));
      return 'accepted';
    } catch (e) {
      return e.message;
    } finally {
      reader.close();
    }
  })();
  ok('installTree: unresolved が無ければ、理由を添えて throw する(fail-closed)', thrownStop.includes('no-assignment') && thrownStop.includes('fail-closed'), true);

  // 4a. 節の外の未解決の登録変数(installTree は節だけを読むので落ちない)。残余の window は代入から当該命令まで。OPCODES.tsv は未知の番号も数える
  const winInst = path.join(T, 'window.exe');
  fs.writeFileSync(winInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('dat') }], {
    outsideOps: [
      (str) => [27, 0, str('x.bin'), 0, 0, 0, 0],
      () => [99, 0, 0, 0, 0, 0, 0],
      (str) => [20, 1, str('$0'), 0, 0, 0, 0],
    ],
  }));
  const winOut = path.join(T, 'window-out');
  const winRun = spawnSync(process.execPath, [TOOL, winInst, winOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 節の外の未解決の $0 は終了コード 0 で残余に書き、OPCODES.tsv は未知の番号 99 も数える', [winRun.status, fs.readFileSync(path.join(winOut, 'OPCODES.tsv'), 'utf8')], [0, 'opcode\tcount\n11\t1\n20\t2\n27\t1\n99\t1\n']);
  const winReader = new Installer(winInst);
  let winWords;
  try {
    winWords = new Script(winReader).words;
  } finally {
    winReader.close();
  }
  const winRows = fs.readFileSync(path.join(winOut, 'RESIDUALS.tsv'), 'utf8').replace(/\n$/, '').split('\n').slice(1).map((l) => l.split('\t'));
  const winWant = [2, 3, 4].map((k) => `${k}:${winWords[k].join(',')}`).join(';');
  ok('CLI --all: 残余の window は、同じ登録変数の代入(命令 2)から当該命令(4)までの生の整数。stop は代入と当該命令の間の未知の命令 99 の理由', [
    winRows.length,
    winRows[0].slice(0, 7),
    winRows[0][7] === winWant,
    winRows[0][7].startsWith('2:27,0,'),
    winRows[0][7].includes(';3:99,0,0,0,0,0,0;'),
    winRows[0][8],
  ], [1, ['4', 'outside-section', 'outside-section', '$0', '0', '3', sha256(Buffer.from('dat'))], true, true, true, 'unknown-opcode:99']);

  // 4a''. 節の外の残余の stop 列: 導けた宛先は空、導けない宛先は止まった理由(SetOutPath と抽出の間の未知の命令 99)。reason 列は outside-section のまま
  const stopInst = path.join(T, 'stop-outside.exe');
  fs.writeFileSync(stopInst, nsisInstaller([], {
    outsideData: [Buffer.from('x'), Buffer.from('y')],
    outsideOps: [
      (str) => [11, str('$INSTDIR\\Data\\Func'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
      () => [99, 0, 0, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('y.wav'), offs[1], 0, 0, 0],
    ],
  }));
  const stopOut = path.join(T, 'stop-outside-out');
  const stopRun = spawnSync(process.execPath, [TOOL, stopInst, stopOut, '--all'], { encoding: 'utf8' });
  const stopRows = fs.readFileSync(path.join(stopOut, 'RESIDUALS.tsv'), 'utf8').replace(/\n$/, '').split('\n').slice(1).map((l) => l.split('\t'));
  ok('CLI --all: 導けた宛先(x.wav)の stop は空、導けない宛先(y.wav)の stop は unknown-opcode:99 で、終了コード 0', [
    stopRun.status,
    stopRows.map((c) => [c[0], c[2], c[8]]),
  ], [0, [['1', 'placed-outside-section', ''], ['3', 'outside-section', 'unknown-opcode:99']]]);

  // 4a'''. 飛び先の出所(source 列): 節の外の未分類の命令 2(エントリ 2・操作数 0)が、SetOutPath の後の抽出 x.wav(エントリ 4)へ飛ぶ。x.wav の stop は jump-target:4、source は 2:2:0=4。導けた y.wav(エントリ 6)の source は空
  const jumpInst = path.join(T, 'jump-source.exe');
  fs.writeFileSync(jumpInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('section a') }], {
    outsideData: [Buffer.from('jumped'), Buffer.from('placed')],
    outsideOps: [
      () => [2, 5, 0, 0, 0, 0, 0],
      (str) => [11, str('$INSTDIR\\Data\\Func'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
      (str) => [11, str('$INSTDIR\\Data\\Other'), 1, 0, 0, 0, 0],
      (str, n, offs) => [20, 1, str('y.wav'), offs[1], 0, 0, 0],
    ],
  }));
  const jumpOut = path.join(T, 'jump-source-out');
  const jumpRun = spawnSync(process.execPath, [TOOL, jumpInst, jumpOut, '--all'], { encoding: 'utf8' });
  const jumpRows = fs.readFileSync(path.join(jumpOut, 'RESIDUALS.tsv'), 'utf8').replace(/\n$/, '').split('\n');
  ok('CLI --all: 飛び先の残余は、見出しの末尾が source で、stop の jump-target:4 の行に飛び先を作った命令・操作数・値(2:2:0=4)を書く。導けた行の source は空', [
    jumpRun.status,
    jumpRows[0].split('\t').at(-1),
    jumpRows.slice(1).map((l) => {
      const c = l.split('\t');
      return [c[0], c[2], c[8], c[9]];
    }),
  ], [0, 'source', [['4', 'outside-section', 'jump-target:4', '2:2:0=4'], ['6', 'placed-outside-section', '', '']]]);
  ok('CLI --all: 飛び先で止まった x.wav は書かず、導けた y.wav は書く', [fs.existsSync(path.join(jumpOut, 'Data/Func/x.wav')), fs.readFileSync(path.join(jumpOut, 'Data/Other/y.wav'), 'utf8')], [false, 'placed']);

  // 4c. FL のユーザーデータ領域の下の宛先は展開せず、導出した宛先(target)を残して user-data として残余に書く。..(unsafe-segment)は残余のまま止める
  const udInst = path.join(T, 'user-data.exe');
  fs.writeFileSync(udInst, nsisInstaller([{ dir: 'Data', name: 'a.dat', data: Buffer.from('dat') }], {
    outsideOps: [
      (str) => [11, str('$DOCUMENTS\\FL\\Presets'), 1, 0, 0, 0, 0],
      (str, at, offs) => [20, 1, str('x.wav'), offs[0], 0, 0, 0],
      (str) => [11, str('$APPDATA\\..\\Evil'), 1, 0, 0, 0, 0],
      (str, at, offs) => [20, 1, str('y.wav'), offs[1], 0, 0, 0],
    ],
    outsideData: [Buffer.from('wav'), Buffer.from('wav2')],
  }));
  const udOut = path.join(T, 'user-data-out');
  const udRun = spawnSync(process.execPath, [TOOL, udInst, udOut, '--all'], { encoding: 'utf8' });
  const udRows = fs.readFileSync(path.join(udOut, 'RESIDUALS.tsv'), 'utf8').replace(/\n$/, '').split('\n').slice(1).map((l) => {
    const c = l.split('\t');
    return [c[2], c[3], c[8]];
  });
  ok('CLI --all: $DOCUMENTS の下の x.wav は展開せず、reason user-data-outside-section・target に導出した宛先・stop は空。..の y.wav は stop unsafe-segment で残す', [
    udRun.status,
    udRows,
    fs.existsSync(path.join(udOut, 'FL')) || fs.existsSync(path.join(udOut, 'x.wav')),
  ], [
    0,
    [
      ['user-data-outside-section', 'x.wav -> $DOCUMENTS\\FL\\Presets\\x.wav', ''],
      ['outside-section', 'y.wav -> $APPDATA\\..\\Evil\\y.wav', 'unsafe-segment'],
    ],
    false,
  ]);

  // 4d. 未配置の残余(unplaced-fl-payload)の診断: 標準エラーに、停止理由・target・バイト数・sha256・先頭 16 バイト、命令 n-6..n を出す。展開の終了コードは変えない
  const diagInst = path.join(T, 'diag.exe');
  const diagPayload = Buffer.from('payload-bytes');
  fs.writeFileSync(diagInst, nsisInstaller([
    { dir: '', name: '$TEMP\\boot.exe', data: Buffer.from('temp') },
    { dir: 'Data', name: 'ok.dat', data: Buffer.from('ok') },
  ], {
    outsideOps: [
      (str) => [27, 0, str('y.bin'), 0, 0, 0, 0],
      (str, at, offs) => [20, 1, str('$0'), offs[0], 0, 0, 0],
      (str, at) => [2, at, 0, 0, 0, 0, 0],
    ],
    outsideData: [diagPayload],
  }));
  const diagOut = path.join(T, 'diag-out');
  const diagRun = spawnSync(process.execPath, [TOOL, diagInst, diagOut, '--all'], { encoding: 'utf8' });
  const diagHead = /installer-extract: 診断: 未配置の残余 (\d+)\(stop=jump-target:(\d+), target=\$0, bytes=(\d+), sha256=([0-9a-f]{64}), 先頭16バイト=([0-9a-f]+)\)/.exec(diagRun.stderr);
  const diagN = diagHead === null ? -1 : Number(diagHead[1]);
  const diagLines = diagRun.stderr.split('\n').filter((l) => l.startsWith('  '));
  ok('CLI --all: 未配置の残余 $0 の診断は、停止理由 jump-target・バイト数・sha256・先頭 16 バイトを標準エラーに出す(終了コードは 0)', [
    diagRun.status,
    diagHead !== null && diagHead[2] === String(diagN) && diagHead[3] === String(diagPayload.length) && diagHead[4] === sha256(diagPayload) && diagHead[5] === diagPayload.toString('hex'),
    (diagRun.stderr.match(/診断/g) ?? []).length,
  ], [0, true, 1]);
  ok('CLI --all: 診断は命令 n-6..n を番号の順に「n: 操作数」で出す(最後の行は残余の抽出命令 n、その前の行は代入)', [
    diagLines.map((l) => l.slice(0, l.indexOf(':', 2)).trim()),
    diagLines.at(-1).startsWith(`  ${diagN}: 20,1,`),
    diagLines.at(-2)?.startsWith(`  ${diagN - 1}: 27,0,`),
  ], [
    Array.from({ length: Math.min(diagN, 6) + 1 }, (_, i) => String(diagN - Math.min(diagN, 6) + i)),
    true,
    true,
  ]);

  // 4b. 未解決の登録変数(宛先が名前不明)は、要求された範囲に入るときだけ止める。無関係な未解決では全体を止めない
  const scopeInst = path.join(T, 'scope.exe');
  fs.writeFileSync(scopeInst, nsisInstaller([
    { dir: 'Data\\Reg', name: 'x.dll', data: Buffer.from('reg dll') },
    { dir: 'Other', name: '$0', betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('other') },
  ]));
  const scopeReader = new Installer(scopeInst);
  let scopeGuest;
  try {
    scopeGuest = installTree(new Script(scopeReader), undefined, []).find(([, p]) => p.endsWith('\\Data\\Reg\\x.dll'))[1];
  } finally {
    scopeReader.close();
  }
  const scopeTsv = path.join(T, 'scope-seed.tsv');
  fs.writeFileSync(scopeTsv, `${scopeGuest}\tdata/x.dll\t${sha256(Buffer.from('reg dll'))}\n`);
  const scopeHost = path.join(T, 'scope-host');
  const scopeSeed = spawnSync(process.execPath, [path.join(ROOT, 'app/scripts/extract-installer.mjs'), scopeInst, scopeHost, '--dlls', emptyTsv, '--seed', scopeTsv, '--plugins', noPlugins, '--external', noPlugins], { encoding: 'utf8' });
  ok('extract-installer --seed: 無関係な未解決の登録変数があっても、要求された seed は書く', [scopeSeed.status, fs.readFileSync(path.join(scopeHost, 'data', 'x.dll'), 'utf8')], [0, 'reg dll']);
  const missingTsv = path.join(T, 'scope-missing.tsv');
  fs.writeFileSync(missingTsv, `${scopeGuest.replace(/Data\\Reg\\x\.dll$/, 'Other\\y.dll')}\tdata/y.dll\t${sha256(Buffer.from('other'))}\n`);
  const scopeMissing = spawnSync(process.execPath, [path.join(ROOT, 'app/scripts/extract-installer.mjs'), scopeInst, path.join(T, 'scope-missing-host'), '--dlls', emptyTsv, '--seed', missingTsv, '--plugins', noPlugins, '--external', noPlugins], { encoding: 'utf8' });
  ok('extract-installer --seed: 要求された guest が未解決の宛先の中かもしれないときは、終了コード 2 で、その旨を出す', [scopeMissing.status, scopeMissing.stderr.includes('未解決')], [2, true]);

  const scopePrefixOut = path.join(T, 'scope-prefix');
  const scopePrefix = spawnSync(process.execPath, [TOOL, scopeInst, scopePrefixOut, 'Data\\Reg\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: 宛先が確定しない未解決の登録変数(宛先 Other\\ の $0)があれば、接頭辞 Data\\Reg\\ と無関係でも、終了コード 1 で何も書かない', [scopePrefix.status, fs.existsSync(scopePrefixOut)], [1, false]);
  const scopeHitOut = path.join(T, 'scope-hit');
  const scopeHit = spawnSync(process.execPath, [TOOL, scopeInst, scopeHitOut, 'Other\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: 未解決の宛先 Other\\ に入り得る接頭辞 Other\\ は、終了コード 1 で何も書かない', [scopeHit.status, fs.existsSync(scopeHitOut)], [1, false]);

  // レビュー指摘の再現: $OUTDIR(Shared)の下の未解決の $0 の値は、要求の接頭辞(Plugins\Fruity\Effects\)の下かもしれない。宛先が確定しないので範囲に関係なく止める
  const hiddenInst = path.join(T, 'hidden-prefix.exe');
  fs.writeFileSync(hiddenInst, nsisInstaller([
    { dir: 'Shared', name: '$0', assignVar: [0, '$INSTDIR\\Plugins\\Fruity\\Effects\\X.dll'], betweenOps: [[99, 0, 0, 0, 0, 0, 0]], data: Buffer.from('x dll') },
  ]));
  const hiddenOut = path.join(T, 'hidden-prefix-out');
  const hiddenRun = spawnSync(process.execPath, [TOOL, hiddenInst, hiddenOut, 'Plugins\\Fruity\\Effects\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: 未解決の $0 の値が要求の接頭辞の下かもしれないなら、終了コード 1 で何も書かない', [hiddenRun.status, fs.existsSync(hiddenOut)], [1, false]);

  // 出力先が $INSTDIR の外の未解決も、値が $INSTDIR 配下かもしれないので、--all と接頭辞のどちらも止める
  const outsideInst = path.join(T, 'scope-outside.exe');
  fs.writeFileSync(outsideInst, nsisInstaller([
    { dir: 'Data\\Reg', name: 'x.dll', data: Buffer.from('reg dll') },
    { outPath: 'D:\\Elsewhere\\Out', name: '$0', data: Buffer.from('outside') },
  ]));
  const outsideOut = path.join(T, 'scope-outside-all');
  const outsideRun = spawnSync(process.execPath, [TOOL, outsideInst, outsideOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: $INSTDIR の外の未解決も、宛先が確定しないので終了コード 1 で何も書かない', [outsideRun.status, fs.existsSync(outsideOut)], [1, false]);
  const outsidePrefixOut = path.join(T, 'scope-outside-prefix');
  const outsidePrefixRun = spawnSync(process.execPath, [TOOL, outsideInst, outsidePrefixOut, 'Data\\Reg\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: $INSTDIR の外の未解決があれば、接頭辞 Data\\Reg\\ の物があっても終了コード 1 で何も書かない', [outsidePrefixRun.status, fs.existsSync(outsidePrefixOut)], [1, false]);
  const scopeAllOut = path.join(T, 'scope-all-inside');
  const scopeAll = spawnSync(process.execPath, [TOOL, scopeInst, scopeAllOut, '--all'], { encoding: 'utf8' });
  ok('CLI --all: $INSTDIR 配下の未解決は、終了コード 1 で何も書かない', [scopeAll.status, fs.existsSync(scopeAllOut)], [1, false]);

  // 5. セクションを跨ぐ同じ guest: 内容が違えば --all と接頭辞モードは 1 で終わり何も書かない。内容が同じなら書く。選ばない guest の衝突では止めない
  const crossSections = (secondBytes, extra = []) =>
    nsisInstaller([{ dir: 'Shared', name: 'a.dll', data: Buffer.from('root') }, ...extra], {
      extraSections: [[{ dir: 'shared', name: 'A.dll', data: Buffer.from(secondBytes) }]],
    });
  const diffInst = path.join(T, 'cross-diff.exe');
  fs.writeFileSync(diffInst, crossSections('other'));
  const diffAll = path.join(T, 'cross-diff-all');
  const diffAllRun = spawnSync(process.execPath, [TOOL, diffInst, diffAll, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 2 つのセクションに内容の違う同じ guest があれば、終了コード 1 で何も書かない', [diffAllRun.status, fs.existsSync(diffAll)], [1, false]);
  const diffPrefix = path.join(T, 'cross-diff-prefix');
  const diffPrefixRun = spawnSync(process.execPath, [TOOL, diffInst, diffPrefix, 'Shared\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: 選んだ guest が内容の違う 2 つのセクションにあれば、終了コード 1 で何も書かない', [diffPrefixRun.status, fs.existsSync(diffPrefix)], [1, false]);
  const sameInst = path.join(T, 'cross-same.exe');
  fs.writeFileSync(sameInst, crossSections('root'));
  const sameAll = path.join(T, 'cross-same-all');
  const sameRun = spawnSync(process.execPath, [TOOL, sameInst, sameAll, '--all'], { encoding: 'utf8' });
  ok('CLI --all: 2 つのセクションの同じ guest が同じ内容なら、終了コード 0 で書く', [sameRun.status, fs.readFileSync(path.join(sameAll, 'shared/A.dll'), 'utf8')], [0, 'root']);
  const unselectedInst = path.join(T, 'cross-unselected.exe');
  fs.writeFileSync(unselectedInst, crossSections('other', [{ dir: 'Data', name: 'b.dat', data: Buffer.from('b') }]));
  const unselectedOut = path.join(T, 'cross-unselected-out');
  const unselectedRun = spawnSync(process.execPath, [TOOL, unselectedInst, unselectedOut, 'Data\\'], { encoding: 'utf8' });
  ok('CLI 接頭辞: 選ばない guest(Shared\\a.dll)の衝突では止めず、Data\\ の物を書く', [unselectedRun.status, fs.readFileSync(path.join(unselectedOut, 'Data/b.dat'), 'utf8')], [0, 'b']);

  const collisionTsv = path.join(T, 'collision.tsv');
  const collisionGuest = regGuest.replace(/Data\\Reg\\x\.dll$/, 'Shared\\a.dll');
  const runSeed = (file, target, want) => {
    fs.writeFileSync(collisionTsv, `${collisionGuest}\tdata/a.dll\t${sha256(Buffer.from(want))}\n`);
    return spawnSync(process.execPath, [path.join(ROOT, 'app/scripts/extract-installer.mjs'), file, target, '--dlls', emptyTsv, '--seed', collisionTsv, '--plugins', noPlugins], { encoding: 'utf8' });
  };
  const diffSeed = path.join(T, 'cross-diff-seed');
  // 後のセクションが seed の SHA-256 と一致していても、衝突を見逃さない。
  const diffSeedRun = runSeed(diffInst, diffSeed, 'other');
  ok('extract-installer --seed: 選んだ guest がセクション間で衝突すれば、終了コード 2 で何も書かない', [diffSeedRun.status, fs.existsSync(diffSeed), diffSeedRun.stderr.includes('複数のセクションに内容の違う同じ guest')], [2, false, true]);
  const sameSeed = path.join(T, 'cross-same-seed');
  const sameSeedRun = runSeed(sameInst, sameSeed, 'root');
  ok('extract-installer --seed: セクション間で内容が一致すれば、SHA-256 を検査して書く', [sameSeedRun.status, fs.readFileSync(path.join(sameSeed, 'data/a.dll'), 'utf8')], [0, 'root']);
  const inventoryOut = path.join(T, 'collision-inventory.tsv');
  const diffInventoryRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/installer-files.mjs'), diffInst, inventoryOut], { encoding: 'utf8' });
  ok('installer-files: セクション間で内容が違えば表を書かない', [diffInventoryRun.status, fs.existsSync(inventoryOut), diffInventoryRun.stderr.includes('複数のセクションに内容の違う同じ guest')], [1, false, true]);
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

process.exitCode = failed ? 1 : 0;
